import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type BotMcpHandlers, BotMcpServerCore, type BotMcpStoreAdapter } from "../../shared/bot-core/mcp-server-core";

const LOOPBACK_HOST = "127.0.0.1";
const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const WAIT_WEBHOOK_PATH_RE = /^\/hooks\/wait\/([a-zA-Z0-9_-]{16,128})$/;
const DEFAULT_MCP_PORT = 18791;
const MAX_MCP_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_WAIT_WEBHOOK_BODY_BYTES = 32 * 1024; // 32 KiB (parity with bot-host/server.ts)
const WAIT_WEBHOOK_TOKEN_RATE_LIMIT_PER_MIN = 20;
const WAIT_WEBHOOK_IP_RATE_LIMIT_PER_MIN = 60;

export type LocalWaitWebhookHandler = (
	token: string,
	body: unknown,
) => Promise<{ status: number; body: Record<string, unknown> }>;

export type LocalBotMcpHttpServerOptions = (
	| { core: BotMcpServerCore }
	| {
			store: BotMcpStoreAdapter;
			handlers: BotMcpHandlers;
			serverName?: string;
			serverVersion?: string;
	  }
) & {
	onWaitWebhook?: LocalWaitWebhookHandler;
};

export interface LocalBotMcpHttpStatus {
	running: boolean;
	port: number | null;
	requestedPort: number | null;
	portFallback: boolean;
	endpointUrl: string | null;
	diagnostic?: string | null;
	portConflictWarning?: string | null;
}

export interface LocalBotMcpStartResult {
	port: number;
	requestedPort: number;
	portFallback: boolean;
	endpointUrl: string;
	diagnostic?: string;
	portConflictWarning?: string;
}

class BodyTooLargeError extends Error {
	constructor(maxBytes: number = MAX_MCP_BODY_BYTES) {
		const label =
			maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))} MiB` : `${Math.round(maxBytes / 1024)} KiB`;
		super(`Request body exceeds ${label} limit.`);
		this.name = "BodyTooLargeError";
	}
}

function writeJson(
	res: ServerResponse,
	status: number,
	payload: Record<string, unknown>,
	extraHeaders?: Record<string, string>,
): void {
	if (res.writableEnded) return;
	const serialized = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json; charset=utf-8",
		"Cache-Control": "no-store",
		"Content-Length": String(Buffer.byteLength(serialized, "utf8")),
		...(extraHeaders ?? {}),
	});
	res.end(serialized);
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_MCP_BODY_BYTES): Promise<string> {
	const rawContentLength = req.headers["content-length"];
	if (typeof rawContentLength === "string") {
		const declared = Number.parseInt(rawContentLength, 10);
		if (Number.isFinite(declared) && declared > maxBytes) {
			req.resume();
			throw new BodyTooLargeError(maxBytes);
		}
	}

	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	let settled = false;

	const fail = (err: Error): void => {
		if (settled) return;
		settled = true;
		reject(err);
	};

	req.on("data", (chunk: Buffer | string) => {
		if (settled) return;
		const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
		totalBytes += buf.length;
		if (totalBytes > maxBytes) {
			req.pause();
			fail(new BodyTooLargeError(maxBytes));
			return;
		}
		chunks.push(buf);
	});
	req.on("end", () => {
		if (settled) return;
		settled = true;
		resolve(Buffer.concat(chunks).toString("utf8"));
	});
	req.on("error", err => fail(err instanceof Error ? err : new Error(String(err))));
	req.on("aborted", () => fail(new Error("Request aborted.")));

	return promise;
}

/**
 * Node.js `node:http` loopback (`127.0.0.1`-only) Streamable HTTP MCP server
 * for Local Bots running inside Electron main (M10).
 *
 * Security & operational invariants:
 * - Strictly binds to `127.0.0.1` (NEVER `0.0.0.0`).
 * - Validates `Host` against loopback hosts (DNS-rebinding protection) and rejects
 *   any request carrying a non-empty `Origin` header (browser cross-origin protection).
 * - Accepts ONLY `POST /mcp` with a strict 1 MiB body cap.
 * - Delegates auth, scope filtering, rate limits, concurrency, revocation, and
 *   idempotency to `BotMcpServerCore`.
 * - Falls back gracefully to an ephemeral `127.0.0.1` port if the preferred port
 *   is already occupied (`EADDRINUSE`).
 */
export class LocalBotMcpHttpServer {
	readonly #core: BotMcpServerCore;
	readonly #onWaitWebhook: LocalWaitWebhookHandler | null;
	readonly #waitHookRateWindows = new Map<string, number[]>();
	#server: Server | null = null;
	#port: number | null = null;
	#requestedPort: number | null = null;
	#portFallback = false;
	#diagnostic: string | null = null;
	#endpointUrl: string | null = null;

	constructor(options: LocalBotMcpHttpServerOptions) {
		this.#core = "core" in options ? options.core : new BotMcpServerCore(options);
		this.#onWaitWebhook = options.onWaitWebhook ?? null;
	}

	getStatus(): LocalBotMcpHttpStatus {
		const running = this.#server !== null && this.#port !== null && this.#endpointUrl !== null;
		return {
			running,
			port: running ? this.#port : null,
			requestedPort: running ? this.#requestedPort : null,
			portFallback: running ? this.#portFallback : false,
			endpointUrl: running ? this.#endpointUrl : null,
			diagnostic: running ? this.#diagnostic : null,
			portConflictWarning: running ? this.#diagnostic : null,
		};
	}

	async start(port?: number): Promise<LocalBotMcpStartResult> {
		const requestedPort =
			port === 0
				? 0
				: typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535
					? port
					: DEFAULT_MCP_PORT;

		if (this.#server !== null && this.#port !== null && this.#endpointUrl !== null) {
			if (port === undefined || (this.#port === requestedPort && !this.#portFallback)) {
				return {
					port: this.#port,
					requestedPort: this.#requestedPort ?? this.#port,
					portFallback: this.#portFallback,
					endpointUrl: this.#endpointUrl,
					...(this.#diagnostic ? { diagnostic: this.#diagnostic, portConflictWarning: this.#diagnostic } : {}),
				};
			}
			await this.stop();
		}

		let boundServer: Server;
		let boundPort: number;
		let portFallback = false;
		let diagnostic: string | null = null;
		try {
			const result = await this.#bindLoopback(requestedPort);
			boundServer = result.server;
			boundPort = result.port;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (code === "EADDRINUSE" && requestedPort !== 0) {
				const fallback = await this.#bindLoopback(0);
				boundServer = fallback.server;
				boundPort = fallback.port;
				portFallback = true;
				diagnostic = `Port ${requestedPort} is already in use; bound Local MCP server to fallback port ${boundPort}.`;
			} else {
				throw error;
			}
		}

		this.#server = boundServer;
		this.#port = boundPort;
		this.#requestedPort = requestedPort === 0 ? boundPort : requestedPort;
		this.#portFallback = portFallback;
		this.#diagnostic = diagnostic;
		this.#endpointUrl = `http://${LOOPBACK_HOST}:${boundPort}/mcp`;
		return {
			port: boundPort,
			requestedPort: this.#requestedPort,
			portFallback,
			endpointUrl: this.#endpointUrl,
			...(diagnostic ? { diagnostic, portConflictWarning: diagnostic } : {}),
		};
	}

	async reconfigurePort(port: number): Promise<LocalBotMcpStartResult> {
		return await this.start(port);
	}

	async stop(): Promise<void> {
		const server = this.#server;
		this.#server = null;
		this.#port = null;
		this.#requestedPort = null;
		this.#portFallback = false;
		this.#diagnostic = null;
		this.#endpointUrl = null;
		if (!server) return;

		server.closeIdleConnections?.();
		server.closeAllConnections?.();
		const { promise, resolve } = Promise.withResolvers<void>();
		server.close(() => resolve());
		await promise;
	}

	#bindLoopback(targetPort: number): Promise<{ server: Server; port: number }> {
		const server = createServer((req, res) => {
			void this.#handleHttpRequest(req, res);
		});
		server.keepAliveTimeout = 5_000;
		const { promise, resolve, reject } = Promise.withResolvers<{ server: Server; port: number }>();

		const onError = (err: Error): void => {
			server.off("listening", onListening);
			try {
				server.close();
			} catch {
				// ignore close error on failed bind
			}
			reject(err);
		};

		const onListening = (): void => {
			server.off("error", onError);
			const addr = server.address() as AddressInfo | null;
			if (!addr || typeof addr.port !== "number") {
				try {
					server.close();
				} catch {
					// ignore
				}
				reject(new Error("Failed to resolve bound loopback MCP port."));
				return;
			}
			resolve({ server, port: addr.port });
		};

		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(targetPort, LOOPBACK_HOST);
		return promise;
	}

	#checkWaitHookRateLimit(key: string, limit: number, now: number): boolean {
		if (this.#waitHookRateWindows.size > 1_000) {
			for (const [k, stamps] of this.#waitHookRateWindows) {
				const live = stamps.filter(ts => now - ts < 60_000);
				if (live.length === 0) this.#waitHookRateWindows.delete(k);
				else this.#waitHookRateWindows.set(k, live);
			}
		}
		const hits = (this.#waitHookRateWindows.get(key) ?? []).filter(ts => now - ts < 60_000);
		if (hits.length >= limit) {
			this.#waitHookRateWindows.set(key, hits);
			return false;
		}
		hits.push(now);
		this.#waitHookRateWindows.set(key, hits);
		return true;
	}

	async #handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
		try {
			const rawHost = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
			if (!LOOPBACK_HOST_HEADER_RE.test(rawHost)) {
				writeJson(res, 403, { error: "Invalid Host header." });
				return;
			}

			const rawOrigin = Array.isArray(req.headers.origin)
				? req.headers.origin.join(",").trim()
				: typeof req.headers.origin === "string"
					? req.headers.origin.trim()
					: "";
			if (rawOrigin.length > 0) {
				writeJson(res, 403, { error: "Browser cross-origin requests are not allowed on local /mcp." });
				return;
			}

			let pathname = "/";
			try {
				pathname = new URL(req.url ?? "/", `http://${LOOPBACK_HOST}`).pathname;
			} catch {
				writeJson(res, 400, { error: "Malformed request URL." });
				return;
			}

			const waitHookMatch = WAIT_WEBHOOK_PATH_RE.exec(pathname);
			if (waitHookMatch) {
				if (!this.#onWaitWebhook) {
					writeJson(res, 404, { error: "Not found." });
					return;
				}
				if (req.method !== "POST") {
					writeJson(res, 405, { error: "Method not allowed. Use POST /hooks/wait/:token." }, { Allow: "POST" });
					return;
				}
				const waitToken = waitHookMatch[1]!;
				const now = Date.now();
				const remoteIp = req.socket?.remoteAddress?.trim() || LOOPBACK_HOST;
				if (
					!this.#checkWaitHookRateLimit(`ip:${remoteIp}`, WAIT_WEBHOOK_IP_RATE_LIMIT_PER_MIN, now) ||
					!this.#checkWaitHookRateLimit(`tok:${waitToken}`, WAIT_WEBHOOK_TOKEN_RATE_LIMIT_PER_MIN, now)
				) {
					writeJson(res, 429, { error: "Wait webhook rate limit exceeded." });
					return;
				}
				let rawBody: string;
				try {
					rawBody = await readJsonBody(req, MAX_WAIT_WEBHOOK_BODY_BYTES);
				} catch (err) {
					if (err instanceof BodyTooLargeError) {
						writeJson(res, 413, { error: err.message });
						return;
					}
					writeJson(res, 400, { error: "Failed to read request body." });
					return;
				}
				let parsedBody: unknown;
				const trimmed = rawBody.trim();
				if (trimmed) {
					const ct = (
						typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : ""
					).toLowerCase();
					if (ct.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
						try {
							parsedBody = JSON.parse(trimmed) as unknown;
						} catch {
							parsedBody = trimmed;
						}
					} else {
						parsedBody = trimmed;
					}
				}
				const waitRes = await this.#onWaitWebhook(waitToken, parsedBody);
				writeJson(res, waitRes.status, waitRes.body);
				return;
			}

			if (pathname !== "/mcp") {
				writeJson(res, 404, { error: "Not found." });
				return;
			}

			if (req.method !== "POST") {
				writeJson(res, 405, { error: "Method not allowed. Use POST /mcp." }, { Allow: "POST" });
				return;
			}

			let rawBody: string;
			try {
				rawBody = await readJsonBody(req);
			} catch (err) {
				if (err instanceof BodyTooLargeError) {
					writeJson(res, 413, { error: err.message });
					return;
				}
				writeJson(res, 400, { error: "Failed to read request body." });
				return;
			}

			let body: unknown;
			try {
				body = rawBody.trim() ? JSON.parse(rawBody) : null;
			} catch {
				writeJson(res, 400, {
					jsonrpc: "2.0",
					id: null,
					error: { code: -32700, message: "Parse error: invalid JSON." },
				});
				return;
			}

			const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : null;
			const result = await this.#core.handleRequest({
				authorizationHeader: authHeader,
				body,
			});
			if (result.body === null) {
				if (!res.writableEnded) {
					res.writeHead(result.status, {
						"Cache-Control": "no-store",
						"Content-Length": "0",
					});
					res.end();
				}
				return;
			}
			writeJson(res, result.status, result.body);
		} catch {
			writeJson(res, 500, { error: "Internal MCP server error." });
		}
	}
}
