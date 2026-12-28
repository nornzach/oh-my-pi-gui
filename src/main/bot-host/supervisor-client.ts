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
	"auto_retry_start",
	"auto_retry_end",
	"auto_compaction_start",
	"auto_compaction_end",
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
	readonly status: 400 | 413;

	constructor(message: string, status: 400 | 413 = 413) {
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
		stdin?: string,
		options?: { timeoutMs?: number },
	): Promise<{ stdout: string; stderr: string; exitCode: number }>;
	listFiles(botId: string, path: string): Promise<BotFileEntry[]>;
	listSessionFiles?(botId: string): Promise<BotFileEntry[]>;
	workspaceDirFor?(botId: string): string;
	readFile(botId: string, path: string): Promise<Uint8Array>;
	writeFile(botId: string, path: string, content: Uint8Array): Promise<void>;
	syncSeed(botId: string): Promise<{ ok: boolean }>;
	fetchVncAsset(botId: string, assetPath: string): Promise<Response>;
	openVncSocket(botId: string): WebSocket;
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
		options?: { skipHostSeed?: boolean },
	): Promise<void>;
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
		stdin?: string,
		options?: { timeoutMs?: number },
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const payload: { args: string[]; stdin?: string; timeoutMs?: number } = { args };
		if (stdin !== undefined) payload.stdin = stdin;
		if (options?.timeoutMs !== undefined) payload.timeoutMs = options.timeoutMs;
		const response = await this.#request(
			`/containers/${encodeURIComponent(botId)}/command`,
			{
				method: "POST",
				body: JSON.stringify(payload),
			},
			options?.timeoutMs ? Math.max(options.timeoutMs + 15_000, 30_000) : 180_000,
		);
		return (await response.json()) as { stdout: string; stderr: string; exitCode: number };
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
		options?: { skipHostSeed?: boolean },
	): Promise<void> {
		const raw = Buffer.from(tarGzBase64, "base64");
		if (raw.byteLength === 0) return;
		// Always update host-level /omp-seed so future bots receive synced credentials even when 0 bots exist yet.
		if (!options?.skipHostSeed) {
			await this.#request("/seed/apply", {
				method: "POST",
				headers: { "content-type": "application/gzip" },
				body: new Blob([Uint8Array.from(raw)]),
			});
		}
		if (!botIds || botIds.length === 0) return;
		for (const botId of botIds) {
			try {
				await this.#request(`/containers/${encodeURIComponent(botId)}/apply-seed`, {
					method: "POST",
					headers: { "content-type": "application/gzip" },
					body: new Blob([Uint8Array.from(raw)]),
				});
			} catch (err) {
				if (err instanceof SupervisorHttpError && (err.status === 404 || err.status === 409)) {
					continue;
				}
				throw err;
			}
		}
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
		const socket = new BunWebSocket(url, {
			headers: {
				authorization: `Bearer ${this.#token}`,
				"x-omp-bot-routine-token": routineToken,
			},
		});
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
				reassembler.clear();
				frame = { type: "log", level: "error", message: "Invalid supervisor frame" };
			}
			if (
				typeof frame === "object" &&
				frame !== null &&
				!Array.isArray(frame) &&
				(frame as Record<string, unknown>).type === "rpc_chunk"
			) {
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
			if (reassembler.pending) reassembler.clear();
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
