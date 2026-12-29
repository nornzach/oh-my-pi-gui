import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { BotEvent } from "../../shared/bot-protocol";
import { BotEventBus, BotRuntime } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import type { BotHostSupervisor, ExecSession } from "./supervisor-client";

class FakeOmpSession implements ExecSession {
	#onFrame: ((frame: Record<string, unknown>) => void) | null = null;
	readonly sent: Array<Record<string, unknown>> = [];
	tokensUsed = 120_000;
	contextWindow = 200_000;
	nextBtwAnswer = "顺便跑一下完整单测";
	compactCalls = 0;
	compactDelayMs = 0;
	readonly rpcOrder: string[] = [];

	attach(onFrame: (frame: Record<string, unknown>) => void): void {
		this.#onFrame = onFrame;
		queueMicrotask(() => onFrame({ type: "ready" }));
	}

	emit(frame: Record<string, unknown>): void {
		this.#onFrame?.(frame);
	}

	send(frame: object): void {
		const record = frame as Record<string, unknown>;
		this.sent.push(record);
		const id = typeof record.id === "string" ? record.id : undefined;
		const type = record.type;
		if (type === "get_state") {
			queueMicrotask(() =>
				this.emit({
					type: "response",
					id,
					success: true,
					data: {
						model: { id: "claude-sonnet-4", provider: "anthropic", contextWindow: this.contextWindow },
						contextUsage: {
							tokens: this.tokensUsed,
							contextWindow: this.contextWindow,
							percent: Math.round((this.tokensUsed / this.contextWindow) * 100),
						},
					},
				}),
			);
			return;
		}
		if (type === "get_context_report") {
			queueMicrotask(() =>
				this.emit({
					type: "response",
					id,
					success: true,
					data: {
						contextWindow: this.contextWindow,
						breakdown: {
							contextWindow: this.contextWindow,
							usedTokens: this.tokensUsed,
							systemPromptTokens: 4_000,
							systemToolsTokens: 10_000,
							systemContextTokens: 6_000,
							messagesTokens: Math.max(0, this.tokensUsed - 20_000),
						},
					},
				}),
			);
			return;
		}
		if (type === "compact") {
			this.compactCalls += 1;
			this.rpcOrder.push("compact:start");
			const finishCompact = () => {
				this.tokensUsed = 42_000;
				this.rpcOrder.push("compact:end");
				this.emit({ type: "response", id, success: true, data: { ok: true } });
			};
			if (this.compactDelayMs > 0) {
				setTimeout(finishCompact, this.compactDelayMs);
			} else {
				queueMicrotask(finishCompact);
			}
			return;
		}
		if (type === "get_session_stats") {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: { totalTokens: 0, cost: 0 } }));
			return;
		}
		if (type === "btw") {
			const recordId = `btw-${Date.now()}`;
			queueMicrotask(() => {
				this.emit({ type: "response", id, success: true, data: { record: { id: recordId } } });
				setTimeout(() => {
					this.emit({
						type: "btw_record",
						record: {
							id: recordId,
							status: "complete",
							answer: this.nextBtwAnswer,
						},
					});
				}, 15);
			});
			return;
		}
		if (type === "prompt") {
			this.rpcOrder.push("prompt:start");
			queueMicrotask(() => {
				this.emit({ type: "response", id, success: true, data: {} });
				this.emit({
					type: "message_end",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "已经帮你修复完这个缓存问题，核心单测全部通过。" }],
					},
				});
				this.emit({ type: "prompt_result", id, status: "completed" });
				this.emit({ type: "session_settled" });
			});
			return;
		}
		if (id) {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: {} }));
		}
	}

	close(): void {
		this.#onFrame = null;
	}
}

describe("Batch B: BotRuntime + BotHostServer real compact RPC, live context usage & warm-cache ghost suggestions", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			await fn?.();
		}
	});

	it("serves /api/bots/:id/compact, emits live bot.context.updated + saved tokens, generates safe DM ghost suggestion, and persists promptSuggestionsEnabled", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-batch-b-"));
		cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

		const store = new BotStore(path.join(tmpDir, "bots.db"));
		cleanups.push(() => store.close());
		const events = new BotEventBus();
		const capturedEvents: BotEvent[] = [];
		const unsub = events.subscribe((ev: BotEvent) => capturedEvents.push(ev));
		cleanups.push(unsub);

		const fakeSession = new FakeOmpSession();
		const fakeSupervisor = {
			backend: "native" as const,
			getContainer: async (botId: string) => ({
				botId,
				containerId: `c-${botId}`,
				name: `omp-bot-${botId}`,
				state: "running" as const,
				vncPort: null,
			}),
			createContainer: async (botId: string) => ({
				botId,
				containerId: `c-${botId}`,
				name: `omp-bot-${botId}`,
				state: "running" as const,
				vncPort: null,
			}),
			ensureContainer: async (botId: string) => ({
				botId,
				containerId: `c-${botId}`,
				name: `omp-bot-${botId}`,
				state: "running" as const,
				vncPort: null,
			}),
			startContainer: async (botId: string) => ({
				botId,
				containerId: `c-${botId}`,
				name: `omp-bot-${botId}`,
				state: "running" as const,
				vncPort: null,
			}),
			stopContainer: async (botId: string) => ({
				botId,
				containerId: `c-${botId}`,
				name: `omp-bot-${botId}`,
				state: "stopped" as const,
				vncPort: null,
			}),
			restartContainer: async (botId: string) => ({
				botId,
				containerId: `c-${botId}`,
				name: `omp-bot-${botId}`,
				state: "running" as const,
				vncPort: null,
			}),
			recreateContainer: async (botId: string) => ({
				botId,
				containerId: `c-${botId}`,
				name: `omp-bot-${botId}`,
				state: "running" as const,
				vncPort: null,
			}),
			deleteContainer: async () => {},
			inspectContainer: async (botId: string) => ({
				botId,
				containerId: `c-${botId}`,
				name: `omp-bot-${botId}`,
				state: "running" as const,
				vncPort: null,
			}),
			statsContainer: async () => null,
			connectExec: async (
				_bot: unknown,
				_routineToken: unknown,
				onFrame: (frame: Record<string, unknown>) => void,
			) => {
				fakeSession.attach(onFrame);
				return fakeSession;
			},
			command: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
			readFile: async () => new Uint8Array(),
			writeFile: async () => {},
			listFiles: async () => [],
			deleteFile: async () => {},
			applySeedBundle: async () => ({ ok: true }),
			extractWorkspace: async () => new Uint8Array(),
			resetSessions: async () => {},
		} as unknown as BotHostSupervisor;

		const runtime = new BotRuntime(store, fakeSupervisor, events, {
			dataDir: tmpDir,
			hostBackend: "native",
		});
		cleanups.push(() => runtime.dispose());

		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(() => host.stop());
		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const authHeaders = {
			Authorization: `Bearer ${host.pairing.token}`,
			"Content-Type": "application/json",
		};

		// 1) Create a bot and send a normal Chinese DM -> emits bot.context.updated & warm-cache ghost suggestion!
		const bot = await runtime.createBot({ name: "Chief", isMain: true, model: "anthropic/claude-sonnet-4" });
		await runtime.sendMessage(bot.id, "帮我查一下缓存失效的原因");

		const deadline = Date.now() + 3_000;
		while (
			Date.now() < deadline &&
			!capturedEvents.some(e => e.type === "bot.suggestion.updated" && e.botId === bot.id && e.suggestion)
		) {
			await new Promise(r => setTimeout(r, 25));
		}

		const ctxEvent = capturedEvents.find(e => e.type === "bot.context.updated" && e.botId === bot.id);
		expect(ctxEvent).toBeTruthy();
		if (ctxEvent?.type === "bot.context.updated") {
			expect(ctxEvent.usage.tokensUsed).toBe(120_000);
			expect(ctxEvent.usage.contextWindow).toBe(200_000);
			expect(ctxEvent.usage.percent).toBe(60);
		}

		const suggestEvent = capturedEvents.find(
			e => e.type === "bot.suggestion.updated" && e.botId === bot.id && Boolean(e.suggestion),
		);
		expect(suggestEvent?.type).toBe("bot.suggestion.updated");
		if (suggestEvent?.type === "bot.suggestion.updated") {
			expect(suggestEvent.suggestion).toBe("顺便跑一下完整单测");
		}

		// Verify warm-cache prompt-suggestion btw call strictly passed maxReadRounds: 0, inject: false, ephemeral: true
		const btwFrame = fakeSession.sent.find(
			f => f.type === "btw" && typeof f.question === "string" && f.question.includes("Predict ONE short"),
		);
		expect(btwFrame).toBeTruthy();
		expect(btwFrame?.maxReadRounds).toBe(0);
		expect(btwFrame?.inject).toBe(false);
		expect(btwFrame?.ephemeral).toBe(true);

		// 2) Call real POST /api/bots/:id/compact -> sends { type: "compact" } RPC and reports saved tokens!
		const compactRes = await fetch(`${baseUrl}/api/bots/${bot.id}/compact`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ customInstructions: "Keep API decisions" }),
		});
		expect(compactRes.status).toBe(200);
		const compactBody = (await compactRes.json()) as {
			ok: boolean;
			usage: { tokensUsed: number; lastSavedTokens: number; compacting: boolean };
		};
		expect(compactBody.ok).toBe(true);
		expect(fakeSession.compactCalls).toBe(1);
		expect(compactBody.usage.tokensUsed).toBe(42_000);
		expect(compactBody.usage.lastSavedTokens).toBe(78_000);
		expect(compactBody.usage.compacting).toBe(false);

		// 3) Verify /api/bootstrap includes contextUsageByBot and bot-compact capability
		const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		const bootBody = (await bootRes.json()) as {
			capabilities: string[];
			contextUsageByBot: Record<string, { tokensUsed: number }>;
			workspaceSettings: { promptSuggestionsEnabled: boolean };
		};
		expect(bootBody.capabilities).toContain("bot-compact");
		expect(bootBody.capabilities).toContain("prompt-suggestions");
		expect(bootBody.contextUsageByBot[bot.id]?.tokensUsed).toBe(42_000);
		expect(bootBody.workspaceSettings.promptSuggestionsEnabled).toBe(true);

		// 4) Toggle promptSuggestionsEnabled off via PATCH /api/workspace-settings and verify persistence + immediate clear event
		const patchRes = await fetch(`${baseUrl}/api/workspace-settings`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ promptSuggestionsEnabled: false }),
		});
		expect(patchRes.status).toBe(200);
		const patchBody = (await patchRes.json()) as { settings: { promptSuggestionsEnabled: boolean } };
		expect(patchBody.settings.promptSuggestionsEnabled).toBe(false);
		expect(store.getWorkspaceSettings().promptSuggestionsEnabled).toBe(false);
		expect(
			capturedEvents.some(e => e.type === "bot.suggestion.updated" && e.botId === bot.id && e.suggestion === null),
		).toBe(true);

		// 5) Concurrency guard: while compactBotContext is in-flight, sendMessage queues and runs ONLY after compact finishes!
		fakeSession.rpcOrder.length = 0;
		fakeSession.compactDelayMs = 80;
		const compactPromise = runtime.compactBotContext(bot.id);
		await new Promise(r => setTimeout(r, 15));
		await runtime.sendMessage(bot.id, "压缩完帮我看看状态");
		await compactPromise;
		const orderDeadline = Date.now() + 2_000;
		while (Date.now() < orderDeadline && !fakeSession.rpcOrder.includes("prompt:start")) {
			await new Promise(r => setTimeout(r, 20));
		}
		expect(fakeSession.rpcOrder.indexOf("compact:start")).toBeGreaterThanOrEqual(0);
		expect(fakeSession.rpcOrder.indexOf("compact:end")).toBeGreaterThan(
			fakeSession.rpcOrder.indexOf("compact:start"),
		);
		expect(fakeSession.rpcOrder.indexOf("prompt:start")).toBeGreaterThan(fakeSession.rpcOrder.indexOf("compact:end"));
	});
});
