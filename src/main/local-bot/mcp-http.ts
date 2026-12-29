import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { type BotMcpHandlers, BotMcpServerCore, type BotMcpStoreAdapter } from "../../shared/bot-core/mcp-server-core";

const LOOPBACK_HOST = "127.0.0.1";
const LOOPBACK_HOST_HEADER_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const WAIT_WEBHOOK_PATH_RE = /^\/hooks\/wait\/([a-zA-Z0-9_-]{16,128})$/;
const DEFAULT_MCP_PORT = 18791;
const MAX_MCP_BODY_BYTES = 1024 * 1024; // 1 MiB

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
	endpointUrl: string | null;
}

class BodyTooLargeError extends Error {
	constructor() {
		super("Request body exceeds 1 MiB limit.");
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

async function readJsonBody(req: IncomingMessage): Promise<string> {
	const rawContentLength = req.headers["content-length"];
	if (typeof rawContentLength === "string") {
		const declared = Number.parseInt(rawContentLength, 10);
		if (Number.isFinite(declared) && declared > MAX_MCP_BODY_BYTES) {
			req.resume();
			throw new BodyTooLargeError();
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
		if (totalBytes > MAX_MCP_BODY_BYTES) {
			req.pause();
			fail(new BodyTooLargeError());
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
	#server: Server | null = null;
	#port: number | null = null;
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
			endpointUrl: running ? this.#endpointUrl : null,
		};
	}

	async start(port?: number): Promise<{ port: number; endpointUrl: string }> {
		const requestedPort =
			port === 0
				? 0
				: typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535
					? port
					: DEFAULT_MCP_PORT;

		if (this.#server !== null && this.#port !== null && this.#endpointUrl !== null) {
			if (port === undefined || this.#port === requestedPort) {
				return { port: this.#port, endpointUrl: this.#endpointUrl };
			}
			await this.stop();
		}

		let boundServer: Server;
		let boundPort: number;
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
			} else {
				throw error;
			}
		}

		this.#server = boundServer;
		this.#port = boundPort;
		this.#endpointUrl = `http://${LOOPBACK_HOST}:${boundPort}/mcp`;
		return { port: boundPort, endpointUrl: this.#endpointUrl };
	}

	async stop(): Promise<void> {
		const server = this.#server;
		this.#server = null;
		this.#port = null;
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
				const waitToken = waitHookMatch[1]!;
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
