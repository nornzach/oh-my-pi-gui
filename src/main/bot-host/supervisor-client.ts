import { createHash, timingSafeEqual } from "node:crypto";
import type { RpcChunkFrame } from "../../shared/rpc-types";
import { ChunkReassembler } from "../rpc-bridge";
import type { BotContainerProfile, BotContainerStats, BotFileEntry, BotProfile } from "./protocol";

export const MAX_JSON_BODY_BYTES = 1024 * 1024;
export const MAX_FILE_BODY_BYTES = 25 * 1024 * 1024;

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

export async function readLimitedJson<T>(request: Request): Promise<T> {
	const body = await readLimitedBody(request, MAX_JSON_BODY_BYTES);
	return JSON.parse(new TextDecoder().decode(body)) as T;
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

export class SupervisorClient {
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
					await new Promise(resolve => setTimeout(resolve, 400));
					continue;
				}
				throw error;
			}
			if (!response.ok) {
				const text = await response.text();
				const err = new Error(`Supervisor ${response.status}: ${text}`);
				if (
					attempt + 1 < maxAttempts &&
					(response.status === 502 || response.status === 503 || response.status === 504)
				) {
					lastError = err;
					await new Promise(resolve => setTimeout(resolve, 400));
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
		const response = await this.#request("/containers", {
			method: "POST",
			body: JSON.stringify({
				id: bot.id,
				profile,
				cpus: bot.containerCpus ?? defaultCpus,
				memoryMb: bot.containerMemoryMb ?? defaultMem,
			}),
		});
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
		const response = await this.#request(`/containers/${encodeURIComponent(bot.id)}/reset`, {
			method: "POST",
			body: JSON.stringify({
				profile,
				cpus: bot.containerCpus ?? defaultCpus,
				memoryMb: bot.containerMemoryMb ?? defaultMem,
				pull: options?.pull === true,
			}),
		});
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
	): Promise<{ stdout: string; stderr: string; exitCode: number }> {
		const response = await this.#request(`/containers/${encodeURIComponent(botId)}/command`, {
			method: "POST",
			body: JSON.stringify({ args, stdin }),
		});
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

	async connectExec(
		bot: BotProfile,
		routineToken: string,
		onMessage: (frame: unknown) => void,
		onClose: () => void,
	): Promise<ExecSession> {
		const url = new URL(`${this.#baseUrl.replace(/^http/, "ws")}/exec`);
		url.searchParams.set("container", `omp-bot-${bot.id}`);
		if (bot.model) url.searchParams.set("model", bot.model);
		if (bot.instructions) url.searchParams.set("instructions", bot.instructions);
		if (bot.approvalMode) url.searchParams.set("approvalMode", bot.approvalMode);
		if (bot.actMode) url.searchParams.set("actMode", bot.actMode);
		if (bot.computerEnabled !== undefined)
			url.searchParams.set("computerEnabled", bot.computerEnabled ? "true" : "false");
		if (bot.computerTakeover) url.searchParams.set("computerTakeover", bot.computerTakeover);
		if (bot.crossInstance !== undefined) url.searchParams.set("crossInstance", bot.crossInstance ? "true" : "false");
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
		const dispatchFrame = (frame: unknown) => {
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
				for (const buffered of pending.splice(0)) onMessage(buffered);
				onMessage({ type: "ready" });
				return;
			}
			if (negotiated) onMessage(frame);
			else pending.push(frame);
		};
		const openTimer = setTimeout(() => {
			opened.reject(new Error("Supervisor exec socket timed out before opening"));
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
				opened.resolve();
			},
			{ once: true },
		);
		socket.addEventListener(
			"error",
			() => {
				clearTimeout(openTimer);
				opened.reject(new Error("Supervisor exec socket failed"));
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
			() => {
				clearTimeout(openTimer);
				opened.reject(new Error("Supervisor exec socket closed before opening"));
				reassembler.clear();
				onClose();
			},
			{ once: true },
		);
		await opened.promise;
		return {
			send: frame => socket.send(JSON.stringify(frame)),
			close: () => socket.close(),
		};
	}
}
