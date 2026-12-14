import { randomBytes } from "node:crypto";
import type { Server, ServerWebSocket } from "bun";
import { nextFireAfter, validateRoutineSchedule } from "../../shared/schedule";
import type {
	BotActMode,
	BotApprovalMode,
	BotComputer,
	BotComputerTakeover,
	BotContainerProfile,
	BotGlobalApprovalPolicy,
	CreateBotInput,
	CreateGroupInput,
	CreateRoutineInput,
	UpdateBotInput,
	UpdateGroupInput,
} from "./protocol";
import { type BotRuntime, wrapRoutinePrompt } from "./runtime";
import type { BotStore } from "./store";
import {
	MAX_FILE_BODY_BYTES,
	RequestBodyError,
	readLimitedBody,
	readLimitedJson,
	timingSafeTokenEqual,
} from "./supervisor-client";

interface EventSocket {
	unsubscribe?: () => void;
	pingTimer?: NodeJS.Timeout;
	botId?: string;
	vnc?: boolean;
	readOnly?: boolean;
	rfbHandshakeDone?: boolean;
	pendingRemote?: Array<string | Buffer | Uint8Array>;
	remote?: WebSocket;
}

const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const error = (message: string, status = 400): Response => json({ error: message }, status);

const VNC_STATIC_PATH = /^(?:app\/|core\/|vendor\/|styles\/|images\/|favicon\.ico$)/;
const ALLOWED_APPROVAL_MODES = new Set<BotApprovalMode>([
	"inherit",
	"smart-auto",
	"ask",
	"workspace-auto",
	"full-auto",
]);
const ALLOWED_GLOBAL_APPROVAL_POLICIES = new Set<BotGlobalApprovalPolicy>(["smart-auto", "full-auto", "ask"]);
const ALLOWED_ACT_MODES = new Set<BotActMode>(["auto", "on", "off"]);
const ALLOWED_TAKEOVER_POLICIES = new Set<BotComputerTakeover>(["fallback", "foreground", "always", "refuse"]);
const ALLOWED_CONTAINER_PROFILES = new Set<BotContainerProfile>(["desktop", "headless"]);
const MAX_APPROVAL_TIMEOUT_SEC = 86_400;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateOptionalString(record: Record<string, unknown>, key: string): string | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") throw new RequestBodyError(`${key} must be a string.`, 400);
	return value;
}

function validateOptionalNullableString(record: Record<string, unknown>, key: string): string | null | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (value === null) return null;
	if (typeof value !== "string") throw new RequestBodyError(`${key} must be a string or null.`, 400);
	return value;
}

function validateOptionalBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
	const value = record[key];
	if (value === undefined) return undefined;
	if (typeof value !== "boolean") throw new RequestBodyError(`${key} must be a boolean.`, 400);
	return value;
}

function validateBotCapabilityFields(
	record: Record<string, unknown>,
): Pick<
	UpdateBotInput,
	| "approvalMode"
	| "actMode"
	| "computerEnabled"
	| "computerTakeover"
	| "crossInstance"
	| "approvalTimeoutSec"
	| "containerProfile"
	| "containerCpus"
	| "containerMemoryMb"
> {
	const result: Pick<
		UpdateBotInput,
		| "approvalMode"
		| "actMode"
		| "computerEnabled"
		| "computerTakeover"
		| "crossInstance"
		| "approvalTimeoutSec"
		| "containerProfile"
		| "containerCpus"
		| "containerMemoryMb"
	> = {};
	if (record.approvalMode !== undefined) {
		if (
			typeof record.approvalMode !== "string" ||
			!ALLOWED_APPROVAL_MODES.has(record.approvalMode as BotApprovalMode)
		) {
			throw new RequestBodyError("Invalid approvalMode.", 400);
		}
		result.approvalMode = record.approvalMode as BotApprovalMode;
	}
	if (record.actMode !== undefined) {
		if (typeof record.actMode !== "string" || !ALLOWED_ACT_MODES.has(record.actMode as BotActMode)) {
			throw new RequestBodyError("Invalid actMode.", 400);
		}
		result.actMode = record.actMode as BotActMode;
	}
	const computerEnabled = validateOptionalBoolean(record, "computerEnabled");
	if (computerEnabled !== undefined) result.computerEnabled = computerEnabled;
	if (record.computerTakeover !== undefined) {
		if (
			typeof record.computerTakeover !== "string" ||
			!ALLOWED_TAKEOVER_POLICIES.has(record.computerTakeover as BotComputerTakeover)
		) {
			throw new RequestBodyError("Invalid computerTakeover.", 400);
		}
		result.computerTakeover = record.computerTakeover as BotComputerTakeover;
	}
	const crossInstance = validateOptionalBoolean(record, "crossInstance");
	if (crossInstance !== undefined) result.crossInstance = crossInstance;
	if (record.approvalTimeoutSec !== undefined) {
		if (
			typeof record.approvalTimeoutSec !== "number" ||
			!Number.isFinite(record.approvalTimeoutSec) ||
			record.approvalTimeoutSec < 0
		) {
			throw new RequestBodyError("approvalTimeoutSec must be a non-negative number.", 400);
		}
		result.approvalTimeoutSec = Math.min(MAX_APPROVAL_TIMEOUT_SEC, Math.round(record.approvalTimeoutSec));
	}
	if (record.containerProfile !== undefined) {
		if (
			typeof record.containerProfile !== "string" ||
			!ALLOWED_CONTAINER_PROFILES.has(record.containerProfile as BotContainerProfile)
		) {
			throw new RequestBodyError("Invalid containerProfile.", 400);
		}
		result.containerProfile = record.containerProfile as BotContainerProfile;
	}
	if (record.containerCpus !== undefined) {
		if (
			typeof record.containerCpus !== "number" ||
			!Number.isFinite(record.containerCpus) ||
			record.containerCpus < 0.5 ||
			record.containerCpus > 16
		) {
			throw new RequestBodyError("containerCpus must be between 0.5 and 16.", 400);
		}
		result.containerCpus = Math.round(record.containerCpus * 2) / 2;
	}
	if (record.containerMemoryMb !== undefined) {
		if (
			typeof record.containerMemoryMb !== "number" ||
			!Number.isFinite(record.containerMemoryMb) ||
			record.containerMemoryMb < 256 ||
			record.containerMemoryMb > 32_768
		) {
			throw new RequestBodyError("containerMemoryMb must be between 256 and 32768.", 400);
		}
		result.containerMemoryMb = Math.round(record.containerMemoryMb);
	}
	return result;
}

function parseCreateBotInput(raw: unknown): CreateBotInput {
	if (!isPlainRecord(raw)) throw new RequestBodyError("Invalid bot payload.", 400);
	if (typeof raw.name !== "string" || !raw.name.trim()) {
		throw new RequestBodyError("Bot name is required.", 400);
	}
	if (raw.engine !== undefined && raw.engine !== "omp") {
		throw new RequestBodyError("Only the omp engine is available.", 400);
	}
	const caps = validateBotCapabilityFields(raw);
	const input: CreateBotInput = {
		name: raw.name,
		...caps,
	};
	const avatar = validateOptionalString(raw, "avatar");
	if (avatar !== undefined) input.avatar = avatar;
	const role = validateOptionalString(raw, "role");
	if (role !== undefined) input.role = role;
	const avatarShape = validateOptionalString(raw, "avatarShape");
	if (avatarShape !== undefined) input.avatarShape = avatarShape;
	const avatarColor = validateOptionalString(raw, "avatarColor");
	if (avatarColor !== undefined) input.avatarColor = avatarColor;
	const instructions = validateOptionalString(raw, "instructions");
	if (instructions !== undefined) input.instructions = instructions;
	const model = validateOptionalString(raw, "model");
	if (model !== undefined) input.model = model;
	const section = validateOptionalNullableString(raw, "section");
	if (section !== undefined) input.section = section;
	const pinned = validateOptionalBoolean(raw, "pinned");
	if (pinned !== undefined) input.pinned = pinned;
	const workDir = validateOptionalNullableString(raw, "workDir");
	if (workDir !== undefined) input.workDir = workDir;
	return input;
}

function parseUpdateBotInput(raw: unknown): UpdateBotInput {
	if (!isPlainRecord(raw)) throw new RequestBodyError("Invalid bot patch payload.", 400);
	const caps = validateBotCapabilityFields(raw);
	const patch: UpdateBotInput = { ...caps };
	const name = validateOptionalString(raw, "name");
	if (name !== undefined) {
		if (!name.trim()) throw new RequestBodyError("Bot name cannot be empty.", 400);
		patch.name = name;
	}
	const role = validateOptionalString(raw, "role");
	if (role !== undefined) patch.role = role;
	const avatar = validateOptionalString(raw, "avatar");
	if (avatar !== undefined) patch.avatar = avatar;
	const avatarShape = validateOptionalString(raw, "avatarShape");
	if (avatarShape !== undefined) patch.avatarShape = avatarShape;
	const avatarColor = validateOptionalString(raw, "avatarColor");
	if (avatarColor !== undefined) patch.avatarColor = avatarColor;
	const instructions = validateOptionalString(raw, "instructions");
	if (instructions !== undefined) patch.instructions = instructions;
	const model = validateOptionalString(raw, "model");
	if (model !== undefined) patch.model = model;
	const section = validateOptionalNullableString(raw, "section");
	if (section !== undefined) patch.section = section;
	const pinned = validateOptionalBoolean(raw, "pinned");
	if (pinned !== undefined) patch.pinned = pinned;
	const workDir = validateOptionalNullableString(raw, "workDir");
	if (workDir !== undefined) patch.workDir = workDir;
	return patch;
}

export interface CorsDecision {
	allowed: boolean;
	allowOrigin: string | null;
}

export function corsOrigin(origin: string | null, requestHost?: string | null): CorsDecision {
	if (origin === null) return { allowed: true, allowOrigin: null };
	if (origin === "null" || origin === "file://") return { allowed: true, allowOrigin: origin };
	try {
		const parsed = new URL(origin);
		if ((parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.origin === origin) {
			if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
				return { allowed: true, allowOrigin: origin };
			}
			const cleanHost = requestHost?.split(",")[0]?.trim().toLowerCase();
			if (cleanHost && parsed.host.toLowerCase() === cleanHost) {
				return { allowed: true, allowOrigin: origin };
			}
		}
	} catch {
		return { allowed: false, allowOrigin: null };
	}
	return { allowed: false, allowOrigin: null };
}

function corsHeaders(cors: CorsDecision): Record<string, string> {
	const headers: Record<string, string> = { vary: "Origin" };
	if (cors.allowOrigin !== null) headers["access-control-allow-origin"] = cors.allowOrigin;
	return headers;
}

function withCors(response: Response, cors: CorsDecision): Response {
	const headers = new Headers(response.headers);
	for (const [name, value] of Object.entries(corsHeaders(cors))) {
		if (name === "vary") {
			const values = new Set(
				(headers.get("vary") ?? "")
					.split(",")
					.map(item => item.trim())
					.filter(Boolean),
			);
			values.add(value);
			headers.set("vary", [...values].join(", "));
		} else {
			headers.set(name, value);
		}
	}
	return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export class PairingRateLimiter {
	readonly #attempts = new Map<string, { startedAt: number; count: number }>();
	readonly #limit: number;
	readonly #windowMs: number;
	readonly #now: () => number;

	constructor(limit = 10, windowMs = 60_000, now: () => number = Date.now) {
		this.#limit = limit;
		this.#windowMs = windowMs;
		this.#now = now;
	}

	check(key: string): { allowed: boolean; retryAfterSeconds: number } {
		const now = this.#now();
		if (this.#attempts.size > 1024) {
			for (const [ip, window] of this.#attempts) {
				if (now - window.startedAt >= this.#windowMs) this.#attempts.delete(ip);
			}
		}
		const current = this.#attempts.get(key);
		if (!current || now - current.startedAt >= this.#windowMs) {
			this.#attempts.set(key, { startedAt: now, count: 1 });
			return { allowed: true, retryAfterSeconds: 0 };
		}
		current.count++;
		const allowed = current.count <= this.#limit;
		return {
			allowed,
			retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((this.#windowMs - (now - current.startedAt)) / 1000)),
		};
	}
}

export class BotHostServer {
	readonly #store: BotStore;
	readonly #runtime: BotRuntime;
	readonly #code: string;
	readonly #token: string;
	readonly #pairingAttempts = new PairingRateLimiter();
	readonly #eventTickets = new Set<string>();
	readonly #vncSockets = new Set<ServerWebSocket<EventSocket>>();
	#unsubscribe: (() => void) | null = null;
	#server: Server<EventSocket> | null = null;

	constructor(store: BotStore, runtime: BotRuntime) {
		this.#store = store;
		this.#runtime = runtime;
		this.#code = store.getSetting("pairing.code") ?? randomBytes(3).toString("hex").toUpperCase();
		this.#token = store.getSetting("pairing.token") ?? randomBytes(32).toString("base64url");
		store.setSetting("pairing.code", this.#code);
		store.setSetting("pairing.token", this.#token);
	}

	get pairing(): { code: string; token: string } {
		return { code: this.#code, token: this.#token };
	}

	start(port: number): Server<EventSocket> {
		const server = Bun.serve<EventSocket>({
			port,
			hostname: "0.0.0.0",
			fetch: async (request, server) => {
				const url = new URL(request.url);
				const requestHost = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
				const cors = corsOrigin(request.headers.get("origin"), requestHost);
				if (!cors.allowed) return withCors(error("Origin not allowed.", 403), cors);
				const respond = (response: Response) => withCors(response, cors);
				const upgradeHeaders = corsHeaders(cors);
				if (request.method === "OPTIONS") {
					return respond(
						new Response(null, {
							headers: {
								"access-control-allow-methods": "GET, POST, PATCH, DELETE, OPTIONS",
								"access-control-allow-headers": "authorization, content-type",
							},
						}),
					);
				}
				if (url.pathname === "/health") return respond(json({ ok: true }));
				if (url.pathname === "/internal/routine-requests" && request.method === "POST") {
					const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
					if (!token || !this.#runtime.hasRoutineToken(token)) return respond(error("Unauthorized.", 401));
					try {
						const body = await readLimitedJson<{ action?: unknown }>(request);
						if (body?.action === "list") {
							const result = this.#runtime.listRoutinesForToken(token);
							return respond(
								json({
									message: JSON.stringify({
										routines: result.routines,
										now: result.now,
										timeZone: result.timeZone,
									}),
								}),
							);
						}
						const proposal = await this.#runtime.proposeRoutine(token, body);
						const targetLabel = proposal.name ?? proposal.routineId ?? "the routine";
						let message: string;
						if (proposal.state === "applied") {
							switch (proposal.action) {
								case "delete":
									message = `Routine "${targetLabel}" was deleted immediately. Tell the person it has been removed (they can undo it from the receipt banner).`;
									break;
								case "pause":
									message = `Routine "${targetLabel}" was paused immediately. Tell the person it is now paused (they can undo it from the receipt banner).`;
									break;
								case "run_now":
									message = `Routine "${targetLabel}" was queued to run now. Tell the person it has been triggered.`;
									break;
								default:
									message = `Routine "${targetLabel}" (${proposal.action}) was applied immediately and is now active. Tell the person it has taken effect (they can undo it from the receipt banner).`;
									break;
							}
						} else {
							message = `A confirmation card is ready for ${targetLabel}. Wait for the person to confirm; do not claim it is applied.`;
						}
						return respond(json({ proposal, message }, 201));
					} catch (cause) {
						if (cause instanceof RequestBodyError) return respond(error(cause.message, cause.status));
						return respond(error(cause instanceof Error ? cause.message : String(cause), 400));
					}
				}
				if (url.pathname === "/api/pair" && request.method === "POST") {
					const remoteIp = server.requestIP(request)?.address ?? "unknown";
					const attempt = this.#pairingAttempts.check(remoteIp);
					if (!attempt.allowed) {
						const response = error("Too many pairing attempts.", 429);
						response.headers.set("retry-after", String(attempt.retryAfterSeconds));
						return respond(response);
					}
					let body: { code?: unknown } | null;
					try {
						body = await readLimitedJson<{ code?: unknown } | null>(request);
					} catch (cause) {
						if (cause instanceof RequestBodyError) return respond(error(cause.message, cause.status));
						return respond(error("Invalid pairing code.", 401));
					}
					if (typeof body?.code !== "string" || !timingSafeTokenEqual(body.code, this.#code)) {
						return respond(error("Invalid pairing code.", 401));
					}
					return respond(json({ token: this.#token }));
				}
				if (url.pathname === "/api/events" && request.method === "GET") {
					const ticket = url.searchParams.get("ticket") ?? "";
					if (!this.#eventTickets.has(ticket)) return respond(error("Unauthorized.", 401));
					this.#eventTickets.delete(ticket);
					if (server.upgrade(request, { data: {}, headers: upgradeHeaders })) return;
					return respond(error("WebSocket upgrade failed.", 500));
				}
				const vncSocket = /^\/api\/bots\/([0-9a-f-]{36})\/computer\/vnc\/websockify$/.exec(url.pathname);
				if (vncSocket) {
					const ticket = url.searchParams.get("ticket") ?? "";
					const botId = vncSocket[1]!;
					const controlMatch = this.#runtime.resolveVncTicket(ticket) === botId;
					const watchMatch =
						!controlMatch &&
						typeof this.#runtime.resolveWatchVncTicket === "function" &&
						this.#runtime.resolveWatchVncTicket(ticket) === botId;
					if (!controlMatch && !watchMatch) return respond(error("Unauthorized.", 401));
					if (
						server.upgrade(request, {
							data: { botId, vnc: true, readOnly: watchMatch },
							headers: upgradeHeaders,
						})
					)
						return;
					return respond(error("WebSocket upgrade failed.", 500));
				}
				const vncTicket = /^\/api\/bots\/([0-9a-f-]{36})\/computer\/vnc\/ticket$/.exec(url.pathname);
				if (vncTicket && request.method === "POST") {
					const authHeader = request.headers.get("authorization") ?? "";
					const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
					if (!timingSafeTokenEqual(bearer, this.#token)) return respond(error("Unauthorized.", 401));
					const computer = await this.#runtime.getComputer(vncTicket[1]!);
					if (computer.profile === "headless") {
						return respond(error("Desktop view is unavailable in headless container mode.", 409));
					}
					const body = await readLimitedJson<{ mode?: unknown }>(request).catch(() => ({}) as { mode?: unknown });
					const watch = body?.mode === "watch";
					if (watch && typeof this.#runtime.issueWatchVncTicket === "function") {
						const ticket = this.#runtime.issueWatchVncTicket(vncTicket[1]!);
						return respond(json({ ticket, mode: "watch" }));
					}
					if (!computer.takeover) return respond(error("Take control before opening the bot desktop.", 409));
					const ticket = this.#runtime.issueVncTicket(vncTicket[1]!);
					return respond(json({ ticket, mode: "control" }));
				}
				const vncPage = /^\/api\/bots\/([0-9a-f-]{36})\/computer\/vnc\/(.*)$/.exec(url.pathname);
				if (vncPage) {
					const path = vncPage[2] ?? "";
					if (path.includes("..") || path.includes("\\")) return respond(error("Invalid VNC path.", 400));
					const isPage = path === "" || path === "vnc.html";
					const isStatic = VNC_STATIC_PATH.test(path);
					if (!isPage && !isStatic) return respond(error("Not found.", 404));
					let watchTicket = false;
					if (isPage) {
						const ticket = url.searchParams.get("ticket") ?? "";
						const botId = vncPage[1]!;
						const controlMatch = this.#runtime.resolveVncTicket(ticket) === botId;
						const watchMatch =
							!controlMatch &&
							typeof this.#runtime.resolveWatchVncTicket === "function" &&
							this.#runtime.resolveWatchVncTicket(ticket) === botId;
						if (!controlMatch && !watchMatch) return respond(error("Unauthorized.", 401));
						watchTicket = watchMatch;
					}
					const computer = await this.#runtime.getComputer(vncPage[1]!);
					if (!computer.ip || (isPage && !watchTicket && !computer.takeover))
						return respond(error("Bot computer is not ready.", 503));
					try {
						const upstream = await fetch(`http://${computer.ip}:6080/${path}`);
						return respond(new Response(upstream.body, { status: upstream.status, headers: upstream.headers }));
					} catch {
						return respond(error("Bot desktop is temporarily unavailable.", 503));
					}
				}
				if (url.pathname.startsWith("/api/")) {
					const authHeader = request.headers.get("authorization") ?? "";
					const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
					if (!timingSafeTokenEqual(bearer, this.#token)) return respond(error("Unauthorized.", 401));
					return respond(await this.#api(request, url));
				}
				return respond(error("Not found.", 404));
			},
			websocket: {
				open: socket => {
					if (socket.data.botId) {
						this.#vncSockets.add(socket);
						void this.#openVnc(socket);
						return;
					}
					socket.data.unsubscribe = this.#runtime.events.subscribe(event => socket.send(JSON.stringify(event)));
					const pingTimer = setInterval(() => {
						try {
							socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
						} catch {
							// socket closing
						}
					}, 25_000);
					pingTimer.unref?.();
					socket.data.pingTimer = pingTimer;
				},
				close: socket => {
					this.#vncSockets.delete(socket);
					if (socket.data.pingTimer) {
						clearInterval(socket.data.pingTimer);
						socket.data.pingTimer = undefined;
					}
					socket.data.unsubscribe?.();
					socket.data.remote?.close();
				},
				message: (socket, message) => {
					if (socket.data.readOnly) {
						// Allow RFB handshake & framebuffer update requests (0, 2, 3), block client input opcodes (4=KeyEvent, 5=PointerEvent, 6=ClientCutText) once initialized.
						const bytes =
							typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
						if (!socket.data.rfbHandshakeDone) {
							// ClientInit is a 1-byte shared-flag frame; SetPixelFormat(0)/SetEncodings(2)/FramebufferUpdateRequest(3) mark post-handshake.
							if (bytes.byteLength >= 4 && (bytes[0] === 0 || bytes[0] === 2 || bytes[0] === 3)) {
								socket.data.rfbHandshakeDone = true;
							}
						} else if (bytes.byteLength > 0 && (bytes[0] === 4 || bytes[0] === 5 || bytes[0] === 6)) {
							return;
						}
					}
					const remote = socket.data.remote;
					if (remote && remote.readyState === WebSocket.OPEN) {
						remote.send(message);
					} else if (socket.data.botId) {
						socket.data.pendingRemote = socket.data.pendingRemote ?? [];
						if (socket.data.pendingRemote.length < 128) socket.data.pendingRemote.push(message);
					}
				},
			},
		});
		this.#server = server;
		this.#unsubscribe = this.#runtime.events.subscribe(event => {
			if (event.type !== "computer.updated" || event.computer.takeover) return;
			for (const socket of this.#vncSockets) {
				if (socket.data.botId === event.computer.botId && !socket.data.readOnly) socket.close();
			}
		});
		return server;
	}

	stop(): void {
		this.#unsubscribe?.();
		this.#unsubscribe = null;
		this.#server?.stop(true);
		this.#server = null;
		this.#eventTickets.clear();
		this.#vncSockets.clear();
	}

	async #openVnc(socket: ServerWebSocket<EventSocket>): Promise<void> {
		try {
			const computer = await this.#runtime.getComputer(socket.data.botId ?? "");
			if (!this.#vncSockets.has(socket) || socket.readyState !== 1) return;
			if (!computer.ip || (!socket.data.readOnly && !computer.takeover))
				throw new Error("Bot computer is not under user control.");
			const remote = new WebSocket(`ws://${computer.ip}:6080/websockify`);
			remote.binaryType = "arraybuffer";
			socket.data.remote = remote;
			remote.addEventListener("open", () => {
				if (!this.#vncSockets.has(socket) || socket.readyState !== 1) {
					remote.close();
					return;
				}
				for (const queued of socket.data.pendingRemote?.splice(0) ?? []) {
					remote.send(queued);
				}
			});
			remote.addEventListener("message", event => {
				if (socket.readyState === 1) socket.send(event.data);
			});
			remote.addEventListener("close", () => {
				if (socket.readyState === 1) socket.close();
			});
			remote.addEventListener("error", () => {
				if (socket.readyState === 1) socket.close();
			});
		} catch {
			if (socket.readyState === 1) socket.close();
		}
	}

	async #api(request: Request, url: URL): Promise<Response> {
		try {
			const parts = url.pathname.split("/").filter(Boolean);
			const route = parts.slice(1);
			if (route.length === 1 && route[0] === "events" && request.method === "POST") {
				const ticket = randomBytes(32).toString("base64url");
				this.#eventTickets.add(ticket);
				setTimeout(() => this.#eventTickets.delete(ticket), 30_000).unref();
				return json({ ticket });
			}
			if (route.length === 1 && route[0] === "pairing" && request.method === "GET") {
				return json({ pairingCode: this.#code });
			}
			if (route.length === 1 && route[0] === "bootstrap" && request.method === "GET") {
				const bots = this.#store.listBots();
				const computers: Record<string, BotComputer> = {};
				for (const bot of bots) {
					computers[bot.id] = this.#store.getComputer(bot.id);
				}
				return json({
					bots,
					routines: this.#store.listRoutines(),
					routineProposals: this.#store.listRoutineProposals(),
					runs: this.#store.listRuns(),
					approvals: this.#store.listApprovals(),
					audit: this.#store.listAudit(),
					groups: this.#store.listGroups(),
					groupMessages: this.#store.listGroupMessages(),
					toolSteps: this.#store.listToolSteps(),
					delegations: this.#store.listDelegations(),
					computers,
					targetSummaries: this.#store.listTargetSummaries(),
					workspaceSettings: this.#store.getWorkspaceSettings(),
					pairingCode: this.#code,
				});
			}
			if (route.length === 1 && route[0] === "read" && request.method === "POST") {
				const body = await readLimitedJson<Record<string, unknown>>(request);
				if (
					!isPlainRecord(body) ||
					typeof body.targetKey !== "string" ||
					!/^(?:bot|group):[\w-]+$/.test(body.targetKey.trim())
				) {
					return error("Valid targetKey is required.", 400);
				}
				const readAt = typeof body.readAt === "number" && Number.isFinite(body.readAt) ? body.readAt : undefined;
				this.#runtime.markRead(body.targetKey, readAt);
				return json({ ok: true });
			}
			if (route.length === 1 && route[0] === "workspace-settings") {
				if (request.method === "GET") return json({ settings: this.#store.getWorkspaceSettings() });
				if (request.method === "PATCH") {
					const body = await readLimitedJson<Record<string, unknown>>(request);
					if (!isPlainRecord(body)) return error("Invalid settings payload.", 400);
					const nextPolicy = body.defaultApprovalMode;
					if (
						nextPolicy !== undefined &&
						(typeof nextPolicy !== "string" ||
							!ALLOWED_GLOBAL_APPROVAL_POLICIES.has(nextPolicy as BotGlobalApprovalPolicy))
					) {
						return error("Invalid defaultApprovalMode.", 400);
					}
					const settings = this.#runtime.updateWorkspaceSettings({
						...(nextPolicy !== undefined ? { defaultApprovalMode: nextPolicy as BotGlobalApprovalPolicy } : {}),
					});
					return json({ settings });
				}
			}
			if (route.length === 1 && route[0] === "bots") {
				if (request.method === "GET") return json({ bots: this.#store.listBots() });
				if (request.method === "POST") {
					const raw = await readLimitedJson<unknown>(request);
					const input = parseCreateBotInput(raw);
					return json({ bot: await this.#runtime.createBot(input) }, 201);
				}
			}
			if (route[0] === "bots" && route[1]) {
				const botId = route[1];
				const bot = this.#store.getBot(botId);
				if (!bot) return error("Bot not found.", 404);
				if (route.length === 2) {
					if (request.method === "GET") return json({ bot, computer: await this.#runtime.getComputer(botId) });
					if (request.method === "PATCH") {
						const raw = await readLimitedJson<unknown>(request);
						const patch = parseUpdateBotInput(raw);
						const updated = await this.#runtime.updateBot(botId, patch);
						return updated ? json({ bot: updated }) : error("Bot not found.", 404);
					}
					if (request.method === "DELETE") {
						await this.#runtime.deleteBot(botId);
						return json({ ok: true });
					}
				}
				if (route[2] === "reset-session" && request.method === "POST") {
					await this.#runtime.resetSession(botId);
					return json({ ok: true });
				}
				if (route[2] === "messages") {
					if (request.method === "GET") return json({ messages: this.#store.listMessages(botId) });
					if (request.method === "POST") {
						const body = await readLimitedJson<{ content?: unknown; attachments?: unknown }>(request);
						const content = typeof body.content === "string" ? body.content : "";
						const attachments = Array.isArray(body.attachments) ? body.attachments : undefined;
						if (!content.trim() && (!attachments || attachments.length === 0)) {
							return error("Message or attachment is required.");
						}
						return json({ run: await this.#runtime.sendMessage(botId, content, attachments) }, 201);
					}
				}
				if (route[2] === "routines") {
					if (request.method === "GET") return json({ routines: this.#store.listRoutines(botId) });
					if (request.method === "POST") {
						const body = await readLimitedJson<Omit<CreateRoutineInput, "botId">>(request);
						if (
							!isPlainRecord(body) ||
							typeof body.name !== "string" ||
							!body.name.trim() ||
							typeof body.prompt !== "string" ||
							!body.prompt.trim() ||
							!body.schedule
						) {
							return error("Routine name, prompt, and schedule are required.");
						}
						const enabled = body.enabled !== false;
						const check = validateRoutineSchedule(body.schedule, Date.now(), enabled);
						if (!check.ok) return error(check.error, 400);
						const routine = this.#store.createRoutine(
							{ ...body, name: body.name.trim(), prompt: body.prompt.trim(), schedule: check.schedule, botId },
							check.nextRunAt,
						);
						this.#runtime.events.emit({ type: "routine.updated", routine });
						this.#audit(routine.botId, "routine.create", routine.name);
						return json({ routine }, 201);
					}
				}
				if (route[2] === "files") {
					if (route[3] === "list" && request.method === "GET") {
						const dir = url.searchParams.get("path") ?? "";
						return json({ entries: await this.#runtime.listFiles(botId, dir) });
					}
					const path = url.searchParams.get("path") ?? "";
					if (!path) return error("File path is required.");
					if (request.method === "GET") {
						const bytes = await this.#runtime.readFile(botId, path);
						return new Response(new Blob([Uint8Array.from(bytes)]), {
							headers: { "content-type": "application/octet-stream" },
						});
					}
					if (request.method === "POST") {
						const body = await readLimitedBody(request, MAX_FILE_BODY_BYTES);
						await this.#runtime.writeFile(botId, path, body);
						return json({ ok: true });
					}
				}
				if (route[2] === "terminal" && request.method === "POST") {
					const body = await readLimitedJson<{ command?: unknown }>(request);
					if (typeof body.command !== "string") return error("Command is required.");
					return json(await this.#runtime.runTerminal(botId, body.command));
				}
				if (route[2] === "clipboard") {
					if (request.method === "GET") return json({ text: await this.#runtime.readClipboard(botId) });
					if (request.method === "POST") {
						const body = await readLimitedJson<{ text?: unknown }>(request);
						if (typeof body.text !== "string") return error("Clipboard text is required.");
						await this.#runtime.writeClipboard(botId, body.text);
						return json({ ok: true });
					}
				}
				if (route[2] === "computer") {
					if (route.length === 3 && request.method === "GET") {
						return json({ computer: await this.#runtime.getComputer(botId) });
					}
					if (route[3] === "stats" && request.method === "GET") {
						return json({ stats: await this.#runtime.getContainerStats(botId) });
					}
					if (route[3] === "start" && request.method === "POST") {
						return json({ computer: await this.#runtime.startComputer(botId) });
					}
					if (route[3] === "stop" && request.method === "POST") {
						return json({ computer: await this.#runtime.stopComputer(botId) });
					}
					if (route[3] === "restart" && request.method === "POST") {
						return json({ computer: await this.#runtime.restartComputer(botId) });
					}
					if (route[3] === "recreate" && request.method === "POST") {
						const body = await readLimitedJson<{ pull?: unknown }>(request).catch(
							() => ({}) as { pull?: unknown },
						);
						return json({ computer: await this.#runtime.recreateComputer(botId, { pull: body?.pull === true }) });
					}
					if (route[3] === "takeover" && request.method === "POST") {
						const body = await readLimitedJson<{ preserveActiveRun?: unknown }>(request).catch(
							() => ({}) as { preserveActiveRun?: unknown },
						);
						return json({
							computer: await this.#runtime.takeover(botId, {
								preserveActiveRun: body?.preserveActiveRun === true,
							}),
						});
					}
					if (route[3] === "release" && request.method === "POST")
						return json({ computer: await this.#runtime.release(botId) });
				}
			}
			if (route[0] === "routines" && route[1]) {
				const routine = this.#store.getRoutine(route[1]);
				if (!routine) return error("Routine not found.", 404);
				if (route.length === 2 && request.method === "PATCH") {
					const body = await readLimitedJson<Record<string, unknown>>(request);
					if (!isPlainRecord(body)) return error("Invalid routine update.", 400);
					const nextEnabled = typeof body.enabled === "boolean" ? body.enabled : routine.enabled;
					const scheduleChanged = body.schedule !== undefined;
					const enabledChanged = typeof body.enabled === "boolean" && body.enabled !== routine.enabled;
					const rawSchedule = scheduleChanged ? body.schedule : routine.schedule;
					const shouldRecomputeNext =
						scheduleChanged || enabledChanged || (nextEnabled && routine.nextRunAt === null);
					let nextSchedule = routine.schedule;
					let nextRunAt = routine.nextRunAt;
					if (scheduleChanged || shouldRecomputeNext) {
						const check = validateRoutineSchedule(rawSchedule, Date.now(), nextEnabled);
						if (!check.ok) return error(check.error, 400);
						nextSchedule = check.schedule;
						nextRunAt = check.nextRunAt;
					}
					const updated = this.#store.updateRoutine(routine.id, {
						...(typeof body.name === "string" && body.name.trim() ? { name: body.name.trim() } : {}),
						...(typeof body.prompt === "string" && body.prompt.trim() ? { prompt: body.prompt.trim() } : {}),
						...(scheduleChanged ? { schedule: nextSchedule } : {}),
						...(typeof body.enabled === "boolean" ? { enabled: nextEnabled } : {}),
						...(shouldRecomputeNext ? { nextRunAt } : {}),
					});
					if (updated) {
						this.#runtime.events.emit({ type: "routine.updated", routine: updated });
						this.#audit(updated.botId, "routine.update", updated.name);
					}
					return json({ routine: updated });
				}
				if (route.length === 2 && request.method === "DELETE") {
					this.#store.deleteRoutine(routine.id);
					this.#runtime.events.emit({ type: "routine.deleted", botId: routine.botId, routineId: routine.id });
					this.#audit(routine.botId, "routine.delete", routine.name);
					return json({ ok: true });
				}
				if (route[2] === "run" && request.method === "POST") {
					const run = await this.#runtime.runManual(
						routine.botId,
						wrapRoutinePrompt(routine),
						routine.id,
						routine.name,
					);
					this.#audit(routine.botId, "routine.run", routine.name, run.id);
					return json({ run }, 201);
				}
				if (route[2] === "pause" && request.method === "POST") {
					const nextEnabled = !routine.enabled;
					let nextRunAt: number | null = null;
					if (nextEnabled) {
						nextRunAt = nextFireAfter(routine.schedule, Date.now());
						if (nextRunAt === null) return error("Invalid or expired schedule.", 400);
					}
					const updated = this.#store.updateRoutine(routine.id, {
						enabled: nextEnabled,
						nextRunAt,
					});
					if (updated) {
						this.#runtime.events.emit({ type: "routine.updated", routine: updated });
						this.#audit(updated.botId, updated.enabled ? "routine.resume" : "routine.pause", updated.name);
					}
					return json({ routine: updated });
				}
			}
			if (route[0] === "routine-proposals" && route[1] && route[2] === "resolve" && request.method === "POST") {
				const body = await readLimitedJson<{ approved?: unknown }>(request);
				const proposal = await this.#runtime.resolveRoutineProposal(route[1], body.approved === true);
				return proposal ? json({ proposal }) : error("Routine proposal not found.", 404);
			}
			if (route[0] === "routine-proposals" && route[1] && route[2] === "undo" && request.method === "POST") {
				const proposal = await this.#runtime.undoRoutineProposal(route[1]);
				return proposal ? json({ proposal }) : error("Routine proposal not found.", 404);
			}
			if (route.length === 1 && route[0] === "runs" && request.method === "GET")
				return json({ runs: this.#store.listRuns() });
			if (route[0] === "runs" && route[1] && route[2] === "cancel" && request.method === "POST") {
				const run = await this.#runtime.cancelRun(route[1]);
				return run ? json({ run }) : error("Run not found.", 404);
			}
			if (route.length === 1 && route[0] === "approvals" && request.method === "GET")
				return json({ approvals: this.#store.listApprovals() });
			if (route[0] === "approvals" && route[1] && route[2] === "resolve" && request.method === "POST") {
				const body = await readLimitedJson<{ approved?: unknown; choice?: unknown }>(request);
				const choice = typeof body.choice === "string" ? body.choice : undefined;
				const approval = await this.#runtime.resolveApproval(route[1], body.approved === true, choice);
				return approval ? json({ approval }) : error("Approval not found.", 404);
			}
			if (route[0] === "groups") {
				if (route.length === 1) {
					if (request.method === "GET") return json({ groups: this.#store.listGroups() });
					if (request.method === "POST") {
						const body = await readLimitedJson<Record<string, unknown>>(request);
						if (!body || typeof body.name !== "string" || !body.name.trim() || !Array.isArray(body.memberIds)) {
							return error("Group name and memberIds are required.");
						}
						const memberIds = body.memberIds.filter(
							(item): item is string => typeof item === "string" && item.trim() !== "",
						);
						const input: CreateGroupInput = {
							name: body.name,
							memberIds,
							...(typeof body.notice === "string" ? { notice: body.notice } : {}),
							...(typeof body.adminBotId === "string" || body.adminBotId === null
								? { adminBotId: body.adminBotId }
								: {}),
							...(body.mode === "admin" || body.mode === "everyone" ? { mode: body.mode } : {}),
							...(typeof body.workDir === "string" || body.workDir === null ? { workDir: body.workDir } : {}),
							...(typeof body.section === "string" || body.section === null ? { section: body.section } : {}),
							...(typeof body.pinned === "boolean" ? { pinned: body.pinned } : {}),
						};
						return json({ group: this.#runtime.createGroup(input) }, 201);
					}
				}
				if (route[1]) {
					const groupId = route[1];
					const group = this.#store.getGroup(groupId);
					if (!group) return error("Group not found.", 404);
					if (route.length === 2) {
						if (request.method === "PATCH") {
							const raw = await readLimitedJson<Record<string, unknown>>(request);
							if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
								return error("Invalid group update payload.");
							}
							const patch: UpdateGroupInput = {
								...(typeof raw.name === "string" ? { name: raw.name } : {}),
								...(typeof raw.notice === "string" ? { notice: raw.notice } : {}),
								...(Array.isArray(raw.memberIds)
									? {
											memberIds: raw.memberIds.filter(
												(item): item is string => typeof item === "string" && item.trim() !== "",
											),
										}
									: {}),
								...(typeof raw.adminBotId === "string" || raw.adminBotId === null
									? { adminBotId: raw.adminBotId }
									: {}),
								...(raw.mode === "admin" || raw.mode === "everyone" ? { mode: raw.mode } : {}),
								...(typeof raw.workDir === "string" || raw.workDir === null ? { workDir: raw.workDir } : {}),
								...(typeof raw.section === "string" || raw.section === null ? { section: raw.section } : {}),
								...(typeof raw.pinned === "boolean" ? { pinned: raw.pinned } : {}),
							};
							return json({ group: this.#runtime.updateGroup(groupId, patch) });
						}
						if (request.method === "DELETE") {
							this.#runtime.deleteGroup(groupId);
							return json({ ok: true });
						}
					}
					if (route[2] === "messages") {
						if (request.method === "GET") return json({ messages: this.#store.listGroupMessages(groupId) });
						if (request.method === "POST") {
							const body = await readLimitedJson<{ content?: unknown; attachments?: unknown }>(request);
							const content = typeof body.content === "string" ? body.content : "";
							const attachments = Array.isArray(body.attachments) ? body.attachments : undefined;
							if (!content.trim() && (!attachments || attachments.length === 0)) {
								return error("Message or attachment is required.");
							}
							return json({ message: await this.#runtime.sendGroupMessage(groupId, content, attachments) }, 201);
						}
					}
				}
			}
			if (route.length === 1 && route[0] === "audit" && request.method === "GET")
				return json({ audit: this.#store.listAudit() });
			return error("Not found.", 404);
		} catch (cause) {
			if (cause instanceof RequestBodyError) return error(cause.message, cause.status);
			return error(cause instanceof Error ? cause.message : String(cause), 500);
		}
	}

	#audit(botId: string, action: string, detail: string, runId: string | null = null): void {
		const entry = this.#store.addAudit(botId, action, "info", detail, runId);
		this.#runtime.events.emit({ type: "audit.created", entry });
	}
}
