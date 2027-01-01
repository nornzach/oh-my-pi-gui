import { createHash, timingSafeEqual } from "node:crypto";
import { isValidVaultKeyName } from "../../shared/bot-core/secret-vault";
import type { RpcChunkFrame } from "../../shared/rpc-types";
import { ChunkReassembler } from "../rpc-bridge";
import type {
	BotActMode,
	BotComputerTakeover,
	BotContainerProfile,
	BotContainerStats,
	BotFileEntry,
	BotProfile,
	RemoteHostBackend,
} from "./protocol";

export interface ExecInitMessage {
	type: "exec_init";
	model?: string;
	instructions?: string;
	approvalMode?: string;
	actMode?: BotActMode;
	computerEnabled?: boolean;
	computerTakeover?: BotComputerTakeover;
	crossInstance?: boolean;
	extraEnv?: Record<string, string>;
}

const MAX_EXEC_EXTRA_ENV_ENTRIES = 64;
const MAX_COMMAND_ENV_ENTRIES = 128;
const COMMAND_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
const RESERVED_COMMAND_ENV_KEYS = new Set([
	"PATH",
	"HOME",
	"DOCKER_HOST",
	"DOCKER_CONFIG",
	"DOCKER_TLS_VERIFY",
	"DOCKER_CERT_PATH",
	"OMP_BOT_ID",
	"PI_CODING_AGENT_DIR",
	"OMP_CODING_AGENT_DIR",
	"SUPERVISOR_TOKEN",
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"NODE_OPTIONS",
]);

export interface BotCommandOptions {
	stdin?: string;
	timeoutMs?: number;
	env?: Record<string, string>;
}

export interface BotCommandResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export function validateCommandEnv(raw: unknown): Record<string, string> | undefined {
	if (raw === undefined) return undefined;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new RequestBodyError("env must be a plain object mapping string keys to string values.", 400);
	}
	const entries = Object.entries(raw as Record<string, unknown>);
	if (entries.length > MAX_COMMAND_ENV_ENTRIES) {
		throw new RequestBodyError(`env exceeds maximum of ${MAX_COMMAND_ENV_ENTRIES} entries.`, 400);
	}
	const validated: Record<string, string> = {};
	let count = 0;
	for (const [key, val] of entries) {
		if (!COMMAND_ENV_KEY_RE.test(key) || RESERVED_COMMAND_ENV_KEYS.has(key)) {
			throw new RequestBodyError(`Invalid env key "${key}".`, 400);
		}
		if (typeof val !== "string" || val.includes("\0")) {
			throw new RequestBodyError(`Invalid env value for "${key}".`, 400);
		}
		validated[key] = val;
		count += 1;
	}
	return count > 0 ? validated : undefined;
}

export function normalizeCommandCallArgs(
	stdinOrOptions?: string | BotCommandOptions,
	options?: { timeoutMs?: number; env?: Record<string, string> },
): BotCommandOptions {
	if (typeof stdinOrOptions === "object" && stdinOrOptions !== null) {
		return {
			stdin: stdinOrOptions.stdin,
			timeoutMs: stdinOrOptions.timeoutMs ?? options?.timeoutMs,
			env: stdinOrOptions.env ?? options?.env,
		};
	}
	return {
		stdin: stdinOrOptions,
		timeoutMs: options?.timeoutMs,
		env: options?.env,
	};
}

export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const MAX_MESSAGE_JSON_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_FILE_BODY_BYTES = 25 * 1024 * 1024;

export const BOT_EVENT_FILTER_TYPES = [
	"agent_start",
	"agent_end",
	"turn_start",
	"turn_end",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"tool_stream_update",
	"auto_retry_start",
	"auto_retry_end",
	"auto_compaction_start",
	"auto_compaction_end",
	"manual_compaction_start",
	"manual_compaction_end",
	"todo_reminder",
	"goal_updated",
	"loop_updated",
	"loop_mode_update",
	"advisor_catchup_start",
	"advisor_catchup_end",
	"advisor_yielded",
	"subagent_lifecycle",
	"subagent_progress",
	"todo_updated",
	"btw_record",
	"notice",
] as const;

export function isSessionSettledFrame(frame: unknown): frame is { type: "session_settled" } {
	return typeof frame === "object" && frame !== null && "type" in frame && frame.type === "session_settled";
}

export function timingSafeTokenEqual(a: string, b: string): boolean {
	if (!a || !b) return false;
	const ha = createHash("sha256").update(a).digest();
	const hb = createHash("sha256").update(b).digest();
	return timingSafeEqual(ha, hb);
}

export function isBotContainerName(value: string): boolean {
	return /^omp-bot-[0-9a-f-]{36}$/.test(value);
}

export class RequestBodyError extends Error {
	readonly status: 400 | 404 | 409 | 413;

	constructor(message: string, status: 400 | 404 | 409 | 413 = 413) {
		super(message);
		this.name = "RequestBodyError";
		this.status = status;
	}
}

export class SupervisorHttpError extends Error {
	readonly status: number;

	constructor(status: number, bodyText: string) {
		super(`Supervisor ${status}: ${bodyText}`);
		this.name = "SupervisorHttpError";
		this.status = status;
	}
}

export async function readLimitedBody(request: Request, maxBytes: number): Promise<Uint8Array> {
	const contentLength = request.headers.get("content-length");
	if (contentLength !== null) {
		if (!/^\d+$/.test(contentLength) || !Number.isSafeInteger(Number(contentLength))) {
			throw new RequestBodyError("Invalid Content-Length.", 400);
		}
		if (Number(contentLength) > maxBytes) throw new RequestBodyError("Request body too large.", 413);
	}
	if (!request.body) return new Uint8Array();

	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel();
				throw new RequestBodyError("Request body too large.", 413);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	const body = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

export async function readLimitedJson<T>(request: Request, maxBytes = MAX_JSON_BODY_BYTES): Promise<T> {
	const body = await readLimitedBody(request, maxBytes);
	try {
		return JSON.parse(new TextDecoder().decode(body)) as T;
	} catch {
		throw new RequestBodyError("Invalid JSON request body.", 400);
	}
}

export interface SupervisorContainer {
	id: string;
	name: string;
	state: "missing" | "stopped" | "running" | "error";
	ip: string | null;
	profile?: BotContainerProfile;
	image?: string | null;
	cpus?: number | null;
	memoryMb?: number | null;
	startedAt?: number | null;
}

export interface ExecSession {
	send(frame: object): void;
	close(): void;
}

export interface BotTerminalOptions {
	cols?: number;
	rows?: number;
	shell?: string;
}

export interface BotTerminalCallbacks {
	onOutput: (data: string) => void;
	onExit: (exitCode: number) => void;
	onError?: (message: string) => void;
}

export interface BotTerminalSession {
	write(data: string | Uint8Array): void;
	resize(cols: number, rows: number): void;
	pause(): void;
	resume(): void;
	close(): void;
}

export type SupervisorTerminalClientFrame =
	| { type: "input"; data: string }
	| { type: "resize"; cols: number; rows: number }
	| { type: "pause" }
	| { type: "resume" }
	| { type: "ping"; ts?: number };

export type SupervisorTerminalServerFrame =
	| { type: "output"; data: string }
	| { type: "exit"; exitCode: number }
	| { type: "error"; message: string }
	| { type: "pong"; ts?: number };

const SAFE_PROVIDER_NAME_RE = /^[a-zA-Z0-9._-]{1,80}$/;

function sanitizeProviderNames(list?: readonly string[]): string[] {
	if (!list || list.length === 0) return [];
	return [
		...new Set(list.map(p => (typeof p === "string" ? p.trim() : "")).filter(p => SAFE_PROVIDER_NAME_RE.test(p))),
	];
}

export interface ApplyAgentSeedOptions {
	skipHostSeed?: boolean;
	preferSeed?: boolean;
	removedProviders?: readonly string[];
	removedCredentialProviders?: readonly string[];
	removedAuthJsonProviders?: readonly string[];
}

export interface ApplyAgentSeedResult {
	ok: boolean;
	seedDirUpdated?: boolean;
	authSkipped?: boolean;
	warnings?: string[];
}

export interface BotHostSupervisor {
	readonly backend?: RemoteHostBackend;
	createContainer(bot: BotProfile): Promise<SupervisorContainer>;
	getContainer(botId: string): Promise<SupervisorContainer>;
	startContainer(botId: string): Promise<SupervisorContainer>;
	stopContainer(botId: string): Promise<SupervisorContainer>;
	restartContainer(botId: string): Promise<SupervisorContainer>;
	recreateContainer(bot: BotProfile, options?: { pull?: boolean }): Promise<SupervisorContainer>;
	getContainerStats(botId: string): Promise<BotContainerStats>;
	deleteContainer(botId: string): Promise<void>;
	command(
		botId: string,
		args: string[],
		stdinOrOptions?: string | BotCommandOptions,
		options?: { timeoutMs?: number; env?: Record<string, string> },
	): Promise<BotCommandResult>;
	listFiles(botId: string, path: string): Promise<BotFileEntry[]>;
	listSessionFiles?(botId: string): Promise<BotFileEntry[]>;
	workspaceDirFor?(botId: string): string;
	readFile(botId: string, path: string): Promise<Uint8Array>;
	writeFile(botId: string, path: string, content: Uint8Array): Promise<void>;
	deleteFile?(botId: string, path: string, options?: { recursive?: boolean }): Promise<void>;
	mkdir?(botId: string, path: string): Promise<void>;
	renameFile?(botId: string, fromPath: string, toPath: string): Promise<void>;
	syncSeed(botId: string): Promise<{ ok: boolean }>;
	fetchVncAsset(botId: string, assetPath: string): Promise<Response>;
	openVncSocket(botId: string): WebSocket;
	openTerminal?(
		botId: string,
		options: BotTerminalOptions,
		callbacks: BotTerminalCallbacks,
	): Promise<BotTerminalSession>;
	connectExec(
		bot: BotProfile,
		routineToken: string,
		onMessage: (frame: unknown) => void,
		onClose: () => void,
		extraEnv?: Record<string, string>,
	): Promise<ExecSession>;
	resetSessions?(botId: string): Promise<void>;
	extractWorkspaceArchive?(botId: string, tarGzBase64: string): Promise<void>;
	applyAgentSeed?(
		tarGzBase64: string,
		botIds?: readonly string[],
		options?: ApplyAgentSeedOptions,
	): Promise<ApplyAgentSeedResult>;
	dispose?(): Promise<void>;
}

export class SupervisorClient implements BotHostSupervisor {
	readonly backend: RemoteHostBackend = "docker";
	readonly #baseUrl: string;
	readonly #token: string;

	constructor(baseUrl: string, token: string) {
		this.#baseUrl = baseUrl.replace(/\/+$/, "");
		this.#token = token;
	}

	async #request(path: string, init?: RequestInit, timeoutMs = 180_000): Promise<Response> {
		const method = (init?.method ?? "GET").toUpperCase();
		const maxAttempts = method === "GET" ? 2 : 1;
		let lastError: unknown;
		for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
			let response: Response;
			try {
				const signal = init?.signal ?? AbortSignal.timeout(timeoutMs);
				response = await fetch(`${this.#baseUrl}${path}`, {
					...init,
					signal,
					headers: {
						authorization: `Bearer ${this.#token}`,
						...(typeof init?.body === "string" ? { "content-type": "application/json" } : {}),
						...(init?.headers ?? {}),
					},
				});
			} catch (error) {
				lastError = error;
				if (!init?.signal?.aborted && attempt + 1 < maxAttempts) {
					await Bun.sleep(400);
					continue;
				}
				throw error;
			}
			if (!response.ok) {
				const text = await response.text();
				const err = new SupervisorHttpError(response.status, text);
				if (
					attempt + 1 < maxAttempts &&
					(response.status === 502 || response.status === 503 || response.status === 504)
				) {
					lastError = err;
					await Bun.sleep(400);
					continue;
				}
				throw err;
			}
			return response;
		}
		throw lastError;
	}

	async createContainer(bot: BotProfile): Promise<SupervisorContainer> {
		const profile: BotContainerProfile = bot.containerProfile === "headless" ? "headless" : "desktop";
		const defaultCpus = profile === "headless" ? 1 : Number(process.env.OMP_BOT_CPUS ?? 2);
		const defaultMem = profile === "headless" ? 1024 : Number(process.env.OMP_BOT_MEMORY_MB ?? 4096);
		const response = await this.#request(
			"/containers",
			{
				method: "POST",
				body: JSON.stringify({
					id: bot.id,
					profile,
					cpus: bot.containerCpus ?? defaultCpus,
					memoryMb: bot.containerMemoryMb ?? defaultMem,
				}),
			},
			450_000,
		);
		return (await response.json()) as SupervisorContainer;
	}

	async getContainer(botId: string): Promise<SupervisorContainer> {
		const response = await this.#request(`/containers/${encodeURIComponent(botId)}`);
		return (await response.json()) as SupervisorContainer;
	}

	async startContainer(botId: string): Promise<SupervisorContainer> {
		const response = await this.#request(`/containers/${encodeURIComponent(botId)}/start`, { method: "POST" });
		return (await response.json()) as SupervisorContainer;
	}

	async stopContainer(botId: string): Promise<SupervisorContainer> {
		const response = await this.#request(`/containers/${encodeURIComponent(botId)}/stop`, { method: "POST" });
		return (await response.json()) as SupervisorContainer;
	}

	async restartContainer(botId: string): Promise<SupervisorContainer> {
		const response = await this.#request(`/containers/${encodeURIComponent(botId)}/restart`, { method: "POST" });
		return (await response.json()) as SupervisorContainer;
	}

	async recreateContainer(bot: BotProfile, options?: { pull?: boolean }): Promise<SupervisorContainer> {
		const profile: BotContainerProfile = bot.containerProfile === "headless" ? "headless" : "desktop";
		const defaultCpus = profile === "headless" ? 1 : Number(process.env.OMP_BOT_CPUS ?? 2);
		const defaultMem = profile === "headless" ? 1024 : Number(process.env.OMP_BOT_MEMORY_MB ?? 4096);
		const response = await this.#request(
			`/containers/${encodeURIComponent(bot.id)}/reset`,
			{
				method: "POST",
				body: JSON.stringify({
					profile,
					cpus: bot.containerCpus ?? defaultCpus,
					memoryMb: bot.containerMemoryMb ?? defaultMem,
					pull: options?.pull === true,
				}),
			},
			options?.pull ? 450_000 : 180_000,
		);
		return (await response.json()) as SupervisorContainer;
	}

	async getContainerStats(botId: string): Promise<BotContainerStats> {
		const response = await this.#request(`/containers/${encodeURIComponent(botId)}/stats`);
		return (await response.json()) as BotContainerStats;
	}

	async deleteContainer(botId: string): Promise<void> {
		await this.#request(`/containers/${encodeURIComponent(botId)}`, { method: "DELETE" });
	}

	async command(
		botId: string,
		args: string[],
		stdinOrOptions?: string | BotCommandOptions,
		options?: { timeoutMs?: number; env?: Record<string, string> },
	): Promise<BotCommandResult> {
		const normalized = normalizeCommandCallArgs(stdinOrOptions, options);
		const validatedEnv = validateCommandEnv(normalized.env);
		const payload: { args: string[]; stdin?: string; timeoutMs?: number; env?: Record<string, string> } = { args };
		if (normalized.stdin !== undefined) payload.stdin = normalized.stdin;
		if (normalized.timeoutMs !== undefined) payload.timeoutMs = normalized.timeoutMs;
		if (validatedEnv !== undefined) payload.env = validatedEnv;
		const response = await this.#request(
			`/containers/${encodeURIComponent(botId)}/command`,
			{
				method: "POST",
				body: JSON.stringify(payload),
			},
			normalized.timeoutMs ? Math.max(normalized.timeoutMs + 15_000, 30_000) : 180_000,
		);
		return (await response.json()) as BotCommandResult;
	}

	async listFiles(botId: string, path: string): Promise<BotFileEntry[]> {
		const response = await this.#request(
			`/containers/${encodeURIComponent(botId)}/files?path=${encodeURIComponent(path)}`,
		);
		const body = (await response.json()) as { entries?: BotFileEntry[] };
		return body.entries ?? [];
	}

	async readFile(botId: string, path: string): Promise<Uint8Array> {
		const response = await this.#request(
			`/containers/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(path)}`,
		);
		return new Uint8Array(await response.arrayBuffer());
	}

	async writeFile(botId: string, path: string, content: Uint8Array): Promise<void> {
		await this.#request(`/containers/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(path)}`, {
			method: "POST",
			body: new Blob([Uint8Array.from(content)]),
		});
	}

	async deleteFile(botId: string, path: string, options?: { recursive?: boolean }): Promise<void> {
		const params = new URLSearchParams({ path });
		if (options?.recursive) params.set("recursive", "1");
		await this.#request(`/containers/${encodeURIComponent(botId)}/file?${params.toString()}`, {
			method: "DELETE",
		});
	}

	async mkdir(botId: string, path: string): Promise<void> {
		await this.#request(`/containers/${encodeURIComponent(botId)}/files/mkdir`, {
			method: "POST",
			body: JSON.stringify({ path }),
		});
	}

	async renameFile(botId: string, fromPath: string, toPath: string): Promise<void> {
		await this.#request(`/containers/${encodeURIComponent(botId)}/files/rename`, {
			method: "POST",
			body: JSON.stringify({ fromPath, toPath }),
		});
	}

	async syncSeed(botId: string): Promise<{ ok: boolean }> {
		const response = await this.#request(`/containers/${encodeURIComponent(botId)}/sync-seed`, {
			method: "POST",
		});
		return (await response.json()) as { ok: boolean };
	}

	async extractWorkspaceArchive(botId: string, tarGzBase64: string): Promise<void> {
		const raw = Buffer.from(tarGzBase64, "base64");
		if (raw.byteLength === 0) return;
		await this.#request(`/containers/${encodeURIComponent(botId)}/extract-workspace`, {
			method: "POST",
			headers: { "content-type": "application/gzip" },
			body: new Blob([Uint8Array.from(raw)]),
		});
	}

	async applyAgentSeed(
		tarGzBase64: string,
		botIds?: readonly string[],
		options?: ApplyAgentSeedOptions,
	): Promise<ApplyAgentSeedResult> {
		const raw = tarGzBase64 ? Buffer.from(tarGzBase64, "base64") : Buffer.alloc(0);
		const removedProviders = sanitizeProviderNames(options?.removedProviders);
		const removedCredentialProviders = sanitizeProviderNames(options?.removedCredentialProviders);
		const removedAuthJsonProviders = sanitizeProviderNames(options?.removedAuthJsonProviders);
		if (
			raw.byteLength === 0 &&
			removedProviders.length === 0 &&
			removedCredentialProviders.length === 0 &&
			removedAuthJsonProviders.length === 0
		) {
			return { ok: true, seedDirUpdated: false, authSkipped: false, warnings: [] };
		}
		const params = new URLSearchParams();
		if (options?.preferSeed) params.set("preferSeed", "1");
		if (removedProviders.length > 0) params.set("removedProviders", removedProviders.join(","));
		if (removedCredentialProviders.length > 0) {
			params.set("removedCredentialProviders", removedCredentialProviders.join(","));
		}
		if (removedAuthJsonProviders.length > 0) {
			params.set("removedAuthJsonProviders", removedAuthJsonProviders.join(","));
		}
		const qs = params.size > 0 ? `?${params.toString()}` : "";
		let seedDirUpdated: boolean | undefined;
		let authSkipped = false;
		const warningSet = new Set<string>();
		const collectResponseMeta = (payload: unknown) => {
			if (!payload || typeof payload !== "object") return;
			const rec = payload as {
				seedDirUpdated?: unknown;
				authSkipped?: unknown;
				warning?: unknown;
				warnings?: unknown;
			};
			if (typeof rec.seedDirUpdated === "boolean") {
				seedDirUpdated = rec.seedDirUpdated;
			}
			if (rec.authSkipped === true) {
				authSkipped = true;
			}
			if (typeof rec.warning === "string" && rec.warning.trim()) {
				warningSet.add(rec.warning.trim());
			}
			if (Array.isArray(rec.warnings)) {
				for (const item of rec.warnings) {
					if (typeof item === "string" && item.trim()) warningSet.add(item.trim());
				}
			}
		};
		// Always update host-level /omp-seed so future bots receive synced credentials even when 0 bots exist yet.
		if (!options?.skipHostSeed) {
			const hostRes = await this.#request(`/seed/apply${qs}`, {
				method: "POST",
				headers: { "content-type": "application/gzip" },
				body: new Blob([Uint8Array.from(raw)]),
			});
			collectResponseMeta(await hostRes.json().catch(() => null));
		}
		if (botIds && botIds.length > 0) {
			for (const botId of botIds) {
				try {
					const containerRes = await this.#request(`/containers/${encodeURIComponent(botId)}/apply-seed${qs}`, {
						method: "POST",
						headers: { "content-type": "application/gzip" },
						body: new Blob([Uint8Array.from(raw)]),
					});
					collectResponseMeta(await containerRes.json().catch(() => null));
				} catch (err) {
					if (err instanceof SupervisorHttpError && (err.status === 404 || err.status === 409)) {
						continue;
					}
					throw err;
				}
			}
		}
		return {
			ok: true,
			...(seedDirUpdated !== undefined ? { seedDirUpdated } : {}),
			...(authSkipped ? { authSkipped: true } : {}),
			warnings: [...warningSet],
		};
	}

	async fetchVncAsset(botId: string, assetPath: string): Promise<Response> {
		return await this.#request(
			`/containers/${encodeURIComponent(botId)}/vnc/asset?path=${encodeURIComponent(assetPath)}`,
			undefined,
			15_000,
		);
	}

	openVncSocket(botId: string): WebSocket {
		const url = new URL(`${this.#baseUrl.replace(/^http/, "ws")}/containers/${encodeURIComponent(botId)}/vnc/ws`);
		const BunWebSocket = WebSocket as unknown as new (
			url: string | URL,
			options: { headers: Record<string, string> },
		) => WebSocket;
		const socket = new BunWebSocket(url, {
			headers: {
				authorization: `Bearer ${this.#token}`,
			},
		});
		socket.binaryType = "arraybuffer";
		return socket;
	}

	async openTerminal(
		botId: string,
		options: BotTerminalOptions,
		callbacks: BotTerminalCallbacks,
	): Promise<BotTerminalSession> {
		const cols = Math.max(20, Math.min(400, Math.floor(options.cols ?? 80)));
		const rows = Math.max(5, Math.min(200, Math.floor(options.rows ?? 24)));
		const url = new URL(
			`${this.#baseUrl.replace(/^http/, "ws")}/containers/${encodeURIComponent(botId)}/terminal/ws`,
		);
		url.searchParams.set("cols", String(cols));
		url.searchParams.set("rows", String(rows));
		if (options.shell?.trim()) {
			url.searchParams.set("shell", options.shell.trim());
		}
		const BunWebSocket = WebSocket as unknown as new (
			url: string | URL,
			options: { headers: Record<string, string> },
		) => WebSocket;
		const socket = new BunWebSocket(url, {
			headers: {
				authorization: `Bearer ${this.#token}`,
			},
		});
		const opened = Promise.withResolvers<void>();
		let settledOpen = false;
		let exitNotified = false;
		const openTimer = setTimeout(() => {
			if (!settledOpen) {
				settledOpen = true;
				opened.reject(new Error("Supervisor terminal socket timed out before opening"));
				try {
					socket.close();
				} catch {
					// ignore
				}
			}
		}, 15_000);
		openTimer.unref?.();

		const sendFrame = (frame: SupervisorTerminalClientFrame): void => {
			if (socket.readyState !== WebSocket.OPEN) return;
			try {
				socket.send(JSON.stringify(frame));
			} catch {
				// ignore send errors on closing socket
			}
		};

		socket.addEventListener(
			"open",
			() => {
				clearTimeout(openTimer);
				if (!settledOpen) {
					settledOpen = true;
					opened.resolve();
				}
			},
			{ once: true },
		);
		socket.addEventListener("message", event => {
			try {
				const parsed = JSON.parse(String(event.data)) as Partial<SupervisorTerminalServerFrame>;
				if (parsed.type === "output" && typeof parsed.data === "string") {
					callbacks.onOutput(parsed.data);
				} else if (parsed.type === "exit") {
					if (!exitNotified) {
						exitNotified = true;
						callbacks.onExit(typeof parsed.exitCode === "number" ? parsed.exitCode : 0);
					}
				} else if (parsed.type === "error" && typeof parsed.message === "string") {
					callbacks.onError?.(parsed.message);
				}
			} catch {
				// ignore malformed frames
			}
		});
		socket.addEventListener(
			"error",
			() => {
				clearTimeout(openTimer);
				if (!settledOpen) {
					settledOpen = true;
					opened.reject(new Error("Supervisor terminal socket failed"));
				} else {
					callbacks.onError?.("Terminal connection error.");
				}
			},
			{ once: true },
		);
		socket.addEventListener(
			"close",
			() => {
				clearTimeout(openTimer);
				if (!settledOpen) {
					settledOpen = true;
					opened.reject(new Error("Supervisor terminal socket closed before opening"));
					return;
				}
				if (!exitNotified) {
					exitNotified = true;
					callbacks.onExit(0);
				}
			},
			{ once: true },
		);

		await opened.promise;
		const decoder = new TextDecoder();
		return {
			write: data => {
				const text = typeof data === "string" ? data : decoder.decode(data);
				if (text.length > 0) sendFrame({ type: "input", data: text });
			},
			resize: (nextCols, nextRows) => {
				const c = Math.max(20, Math.min(400, Math.floor(nextCols)));
				const r = Math.max(5, Math.min(200, Math.floor(nextRows)));
				sendFrame({ type: "resize", cols: c, rows: r });
			},
			pause: () => sendFrame({ type: "pause" }),
			resume: () => sendFrame({ type: "resume" }),
			close: () => {
				try {
					socket.close();
				} catch {
					// ignore
				}
			},
		};
	}

	async connectExec(
		bot: BotProfile,
		routineToken: string,
		onMessage: (frame: unknown) => void,
		onClose: () => void,
		extraEnv?: Record<string, string>,
	): Promise<ExecSession> {
		const url = new URL(`${this.#baseUrl.replace(/^http/, "ws")}/exec`);
		url.searchParams.set("container", `omp-bot-${bot.id}`);
		let safeExtraEnv: Record<string, string> | undefined;
		if (extraEnv) {
			const filtered: Record<string, string> = {};
			let count = 0;
			for (const [key, val] of Object.entries(extraEnv)) {
				if (count >= MAX_EXEC_EXTRA_ENV_ENTRIES) break;
				if (isValidVaultKeyName(key) && typeof val === "string" && !val.includes("\0")) {
					filtered[key] = val;
					count += 1;
				}
			}
			if (count > 0) safeExtraEnv = filtered;
		}
		const initMessage: ExecInitMessage = {
			type: "exec_init",
			...(bot.model ? { model: bot.model } : {}),
			...(bot.instructions ? { instructions: bot.instructions } : {}),
			...(bot.approvalMode ? { approvalMode: bot.approvalMode } : {}),
			...(bot.actMode ? { actMode: bot.actMode } : {}),
			...(bot.computerEnabled !== undefined ? { computerEnabled: bot.computerEnabled } : {}),
			...(bot.computerTakeover ? { computerTakeover: bot.computerTakeover } : {}),
			...(bot.crossInstance !== undefined ? { crossInstance: bot.crossInstance } : {}),
			...(safeExtraEnv ? { extraEnv: safeExtraEnv } : {}),
		};
		const BunWebSocket = WebSocket as unknown as new (
			url: string | URL,
			options: { headers: Record<string, string> },
		) => WebSocket;
		const headers: Record<string, string> = {
			authorization: `Bearer ${this.#token}`,
		};
		if (routineToken) {
			headers["x-omp-bot-routine-token"] = routineToken;
		}
		const socket = new BunWebSocket(url, { headers });
		const opened = Promise.withResolvers<void>();
		const pending: unknown[] = [];
		const reassembler = new ChunkReassembler();
		let readySeen = false;
		let negotiated = false;
		let openSettled = false;
		let wasOpened = false;
		let lastErrorLog: string | null = null;
		const captureErrorLog = (frame: unknown) => {
			if (typeof frame !== "object" || frame === null || !("type" in frame) || frame.type !== "log") return;
			const rec = frame as { level?: unknown; message?: unknown };
			if (rec.level !== "error" || typeof rec.message !== "string") return;
			const trimmed = rec.message.trim();
			if (!trimmed || /^Bot process exited \(0\)\.$/.test(trimmed)) return;
			const isGenericExit = /^Bot process exited \(\d+\)\.$/.test(trimmed);
			if (!isGenericExit || !lastErrorLog) {
				lastErrorLog = trimmed.length > 260 ? `${trimmed.slice(0, 260)}…` : trimmed;
			}
		};
		const dispatchFrame = (frame: unknown) => {
			if (typeof frame === "object" && frame !== null && "type" in frame && frame.type === "log") {
				captureErrorLog(frame);
				// Always forward log frames immediately (even pre-negotiation) so boot crash stderr is never dropped.
				onMessage(frame);
				return;
			}
			if (isSessionSettledFrame(frame)) {
				// Always surface session_settled cleanly so multi-turn goal/loop/advisor runs settle deterministically.
				if (negotiated) onMessage(frame);
				else pending.push(frame);
				return;
			}
			if (typeof frame === "object" && frame !== null && "type" in frame && frame.type === "ready" && !readySeen) {
				readySeen = true;
				socket.send(JSON.stringify({ type: "negotiate_protocol", id: "bot-negotiate", protocolVersion: 2 }));
				return;
			}
			if (
				typeof frame === "object" &&
				frame !== null &&
				"type" in frame &&
				frame.type === "response" &&
				"command" in frame &&
				frame.command === "negotiate_protocol"
			) {
				negotiated = true;
				// Enable delta-only message updates to eliminate O(N^2) full-snapshot retransmissions over WS.
				try {
					socket.send(
						JSON.stringify({
							type: "set_event_filter",
							id: "bot-event-filter",
							events: BOT_EVENT_FILTER_TYPES,
							messageUpdates: "delta",
						}),
					);
				} catch {
					// ignore if closing
				}
				for (const buffered of pending.splice(0)) onMessage(buffered);
				onMessage({ type: "ready" });
				return;
			}
			if (negotiated) onMessage(frame);
			else pending.push(frame);
		};
		const openTimer = setTimeout(() => {
			if (!openSettled) {
				openSettled = true;
				opened.reject(new Error("Supervisor exec socket timed out before opening"));
			}
			try {
				socket.close();
			} catch {
				// ignore close errors on timed-out socket
			}
		}, 30_000);
		openTimer.unref?.();
		socket.addEventListener(
			"open",
			() => {
				clearTimeout(openTimer);
				if (!openSettled) {
					openSettled = true;
					wasOpened = true;
					socket.send(JSON.stringify(initMessage));
					opened.resolve();
				}
			},
			{ once: true },
		);
		socket.addEventListener(
			"error",
			event => {
				clearTimeout(openTimer);
				if (!openSettled) {
					openSettled = true;
					const rawMsg = (event as { message?: unknown }).message;
					const errMsg = typeof rawMsg === "string" && rawMsg.trim() ? rawMsg.trim() : "";
					const detail = [lastErrorLog, errMsg].filter(Boolean).join(" — ");
					opened.reject(
						new Error(detail ? `Supervisor exec socket failed: ${detail}` : "Supervisor exec socket failed"),
					);
				}
			},
			{ once: true },
		);
		socket.addEventListener("message", event => {
			let frame: unknown;
			try {
				frame = JSON.parse(String(event.data)) as unknown;
			} catch {
				// Non-JSON / malformed supervisor frames become `{ type: "log" }` and must not wipe in-flight chunks.
				frame = { type: "log", level: "error", message: "Invalid supervisor frame" };
			}
			const frameType =
				typeof frame === "object" && frame !== null && !Array.isArray(frame)
					? (frame as Record<string, unknown>).type
					: undefined;
			if (frameType === "rpc_chunk") {
				try {
					const full = reassembler.feed(frame as RpcChunkFrame);
					if (full) {
						const reassembled = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(full)) as unknown;
						dispatchFrame(reassembled);
					}
				} catch {
					reassembler.clear();
				}
				return;
			}
			// Interleaved stderr/stdout `{ type: "log" }` frames must not abort in-progress `rpc_chunk` reassembly.
			if (frameType !== "log" && reassembler.pending) reassembler.clear();
			dispatchFrame(frame);
		});
		socket.addEventListener(
			"close",
			event => {
				clearTimeout(openTimer);
				const closeReason =
					typeof event.reason === "string" && event.reason.trim()
						? event.reason.trim()
						: event.code && event.code !== 1000 && event.code !== 1005
							? `close code ${event.code}`
							: "";
				if (!openSettled) {
					openSettled = true;
					const detail = [lastErrorLog, closeReason].filter(Boolean).join(" — ");
					opened.reject(
						new Error(
							detail
								? `Supervisor exec socket closed before opening: ${detail}`
								: "Supervisor exec socket closed before opening",
						),
					);
				} else if (!negotiated && !lastErrorLog && closeReason) {
					onMessage({
						type: "log",
						level: "error",
						message: `Supervisor exec closed before ready (${closeReason}).`,
					});
				}
				pending.length = 0;
				reassembler.clear();
				if (wasOpened) onClose();
			},
			{ once: true },
		);
		await opened.promise;
		return {
			send: frame => {
				if (socket.readyState !== WebSocket.OPEN) return;
				try {
					socket.send(JSON.stringify(frame));
				} catch {
					// socket closing
				}
			},
			close: () => {
				try {
					socket.close();
				} catch {
					// ignore
				}
			},
		};
	}
}
