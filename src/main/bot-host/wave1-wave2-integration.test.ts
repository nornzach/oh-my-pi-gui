import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BrowserSecretProtectionBubble } from "../../shared/bot-core/browser-secret-bubble";
import type { BotAgentWait, BotEvent, BotSpeculativeDiffResult, BotVaultSecretMeta } from "../../shared/bot-protocol";
import { COMPANION_BRIDGE_PROTOCOL_VERSION } from "../../shared/companion-bridge-protocol";
import { computeWebhookSignature } from "./channels/webhook";
import { BotEventBus, BotRuntime } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import type { BotHostSupervisor, ExecSession } from "./supervisor-client";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

interface HostToolCallResult {
	text: string;
	isError: boolean;
}

class FakeOmpSession implements ExecSession {
	#onFrame: ((frame: Record<string, unknown>) => void) | null = null;
	readonly prompts: string[] = [];
	readonly sentFrames: Array<Record<string, unknown>> = [];
	readonly #toolWaiters = new Map<string, (res: HostToolCallResult) => void>();
	#toolSeq = 0;
	onPrompt?: (promptText: string, session: FakeOmpSession) => Promise<string | undefined> | string | undefined;

	attach(onFrame: (frame: Record<string, unknown>) => void): void {
		this.#onFrame = onFrame;
		queueMicrotask(() => onFrame({ type: "ready" }));
	}

	emit(frame: Record<string, unknown>): void {
		this.#onFrame?.(frame);
	}

	invokeHostTool(toolName: string, args: Record<string, unknown>): Promise<HostToolCallResult> {
		const callId = `htc-${++this.#toolSeq}`;
		const deferred = Promise.withResolvers<HostToolCallResult>();
		this.#toolWaiters.set(callId, deferred.resolve);
		this.emit({ type: "host_tool_call", id: callId, toolName, arguments: args });
		return deferred.promise;
	}

	send(frame: object): void {
		const rec = frame as Record<string, unknown>;
		this.sentFrames.push(rec);
		const id = typeof rec.id === "string" ? rec.id : undefined;
		const type = rec.type;
		if (type === "host_tool_result" && id) {
			const resolve = this.#toolWaiters.get(id);
			if (resolve) {
				this.#toolWaiters.delete(id);
				const result = rec.result as { content?: Array<{ text?: string }> } | undefined;
				const text = result?.content?.map(part => part.text ?? "").join("") ?? "";
				resolve({ text, isError: rec.isError === true });
			}
			return;
		}
		if (type === "get_state" && id) {
			queueMicrotask(() =>
				this.emit({
					type: "response",
					id,
					success: true,
					data: { sessionFile: "/tmp/wave-e2e.jsonl" },
				}),
			);
			return;
		}
		if (type === "get_session_stats" && id) {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: { totalTokens: 0, cost: 0 } }));
			return;
		}
		if (type === "prompt" && id) {
			const msg = typeof rec.message === "string" ? rec.message : "";
			this.prompts.push(msg);
			queueMicrotask(() => {
				this.emit({ type: "response", id, success: true, data: {} });
				void Promise.resolve()
					.then(async () => {
						const reply = (await this.onPrompt?.(msg, this)) ?? "OK";
						this.emit({
							type: "message_end",
							message: { role: "assistant", content: [{ type: "text", text: reply }] },
						});
						this.emit({ type: "prompt_result", id, status: "completed" });
						this.emit({ type: "session_settled" });
					})
					.catch(err => {
						this.emit({
							type: "prompt_result",
							id,
							status: "error",
							error: err instanceof Error ? err.message : String(err),
						});
						this.emit({ type: "session_settled" });
					});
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

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error(`Timed out waiting for: ${label}`);
}

function runGitSync(cwd: string, args: string[]): string {
	const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	if (res.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(res.stderr)}`);
	}
	return new TextDecoder().decode(res.stdout).trim();
}

function createLoopbackSupervisor(
	backend: "native" | "docker",
	workRoot: string,
	getSession: (botId: string) => FakeOmpSession,
): BotHostSupervisor {
	return {
		backend,
		workspaceDirFor: (botId: string) => path.join(workRoot, botId),
		ensureContainer: async () => ({ id: "c1", name: "bot", state: "running", ip: "127.0.0.1", profile: "desktop" }),
		getContainer: async () => ({ id: "c1", name: "bot", state: "running", ip: "127.0.0.1", profile: "desktop" }),
		startContainer: async () => ({ id: "c1", name: "bot", state: "running", ip: "127.0.0.1", profile: "desktop" }),
		stopContainer: async () => ({ id: "c1", name: "bot", state: "stopped", ip: null, profile: "desktop" }),
		restartContainer: async () => ({ id: "c1", name: "bot", state: "running", ip: "127.0.0.1", profile: "desktop" }),
		removeContainer: async () => undefined,
		connectExec: async (bot: { id: string }, _token: string, onFrame: (frame: Record<string, unknown>) => void) => {
			const session = getSession(bot.id);
			session.attach(onFrame);
			return session;
		},
		command: async (_botId: string, args: string[], cwd?: string) => {
			const proc = Bun.spawn(args, {
				cwd: cwd && fs.existsSync(cwd) ? cwd : workRoot,
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			return { stdout, stderr, exitCode };
		},
		listFiles: async () => [],
		readFile: async () => new Uint8Array(),
		writeFile: async () => undefined,
		deleteFile: async () => undefined,
		createDirectory: async () => undefined,
		renameFile: async () => undefined,
	} as unknown as BotHostSupervisor;
}

describe("Wave 1 + Wave 2 live loopback BotHostServer integration", () => {
	test("end-to-end HTTP + WS flow: /api/pair, /api/tokens, /api/memory V2, /hooks/:id taint, PATCH /api/vault/:key, /api/waits wake & extend, GET /api/briefings/:id/speculative/diff, /api/extensions & /api/lab/services actions, and Companion hello/watermark guard", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-w1w2-live-"));
		const workRoot = path.join(tmpDir, "workspaces");
		const agentDir = path.join(tmpDir, "agent");
		fs.mkdirSync(workRoot, { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });

		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const emittedEvents: BotEvent[] = [];
		const unsubEvents = events.subscribe(evt => emittedEvents.push(evt));

		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string): FakeOmpSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const runtime = new BotRuntime(store, createLoopbackSupervisor("native", workRoot, getSession), events, {
			hostBackend: "native",
			dataDir: tmpDir,
			agentDir,
			forkOmpRpcSupported: false,
		});
		await runtime.ensureBrainReady();

		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			unsubEvents();
			host.stop();
			await runtime.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const chief = store.ensureChiefBot();

		// 1) /api/pair & /api/pairing code rotation + bootstrap omits pairingCode (F-08)
		const adminHeaders = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};
		const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: adminHeaders });
		expect(bootRes.status).toBe(200);
		const bootJson = (await bootRes.json()) as { pairingCode?: string };
		expect(bootJson.pairingCode).toBeUndefined();

		const pairCodeRes = await fetch(`${baseUrl}/api/pairing`, { headers: adminHeaders });
		expect(pairCodeRes.status).toBe(200);
		const { pairingCode: code1 } = (await pairCodeRes.json()) as { pairingCode: string };
		const pair1Res = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: code1, label: "Device One" }),
		});
		expect(pair1Res.status).toBe(200);
		const paired1 = (await pair1Res.json()) as { token: string; tokenId: string };
		expect(paired1.token).toBeTruthy();

		// Old pairing code cannot be reused, and GET /api/pairing rotates to a new code immediately
		const replayPairRes = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: code1, label: "Replay" }),
		});
		expect(replayPairRes.status).toBe(401);
		const pairCodeRes2 = await fetch(`${baseUrl}/api/pairing`, { headers: adminHeaders });
		const { pairingCode: code2 } = (await pairCodeRes2.json()) as { pairingCode: string };
		expect(code2).not.toBe(code1);

		const pair2Res = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: code2, label: "Device Two" }),
		});
		expect(pair2Res.status).toBe(200);
		const paired2 = (await pair2Res.json()) as { token: string; tokenId: string };

		// 2) /api/tokens list, rotate, revoke (F-08)
		const tokHeaders = (tok: string) => ({
			authorization: `Bearer ${tok}`,
			"content-type": "application/json",
		});
		const listTokRes = await fetch(`${baseUrl}/api/tokens`, { headers: tokHeaders(paired1.token) });
		expect(listTokRes.status).toBe(200);
		const listTokBody = (await listTokRes.json()) as {
			tokens: Array<{ id: string; label: string }>;
			currentTokenId: string;
		};
		expect(listTokBody.currentTokenId).toBe(paired1.tokenId);
		expect(listTokBody.tokens.some(t => t.id === paired2.tokenId)).toBe(true);

		const rotateRes = await fetch(`${baseUrl}/api/tokens/${paired1.tokenId}/rotate`, {
			method: "POST",
			headers: tokHeaders(paired1.token),
		});
		expect(rotateRes.status).toBe(200);
		const rotated = (await rotateRes.json()) as { token: string };
		expect(rotated.token).not.toBe(paired1.token);

		// Old secret immediately rejected with 401; rotated secret succeeds
		expect((await fetch(`${baseUrl}/api/tokens`, { headers: tokHeaders(paired1.token) })).status).toBe(401);
		expect((await fetch(`${baseUrl}/api/tokens`, { headers: tokHeaders(rotated.token) })).status).toBe(200);

		const authHeaders = tokHeaders(rotated.token);

		// Revoke Device Two -> immediately 401
		const revokeRes = await fetch(`${baseUrl}/api/tokens/${paired2.tokenId}`, {
			method: "DELETE",
			headers: authHeaders,
		});
		expect(revokeRes.status).toBe(200);
		expect((await fetch(`${baseUrl}/api/tokens`, { headers: tokHeaders(paired2.token) })).status).toBe(401);

		// 3) /api/memory V2 roundtrip (P2-16)
		const memCreateRes = await fetch(`${baseUrl}/api/memory`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				scope: "bot",
				scopeId: chief.id,
				kind: "decision",
				content: "Deploy on Tuesdays only",
				sourceKind: "chat",
				sourceRef: "release-policy",
				trustLevel: "trusted_user",
				confidence: 0.95,
				keywords: ["deploy", "tuesday"],
				links: ["policy-1"],
				validFrom: "2026-01-01T00:00:00.000Z",
			}),
		});
		expect(memCreateRes.status).toBe(201);
		const { item: createdMem } = (await memCreateRes.json()) as {
			item: { id: string; trustLevel?: string; keywords?: string[]; confidence?: number };
		};
		expect(createdMem.trustLevel).toBe("trusted_user");
		expect(createdMem.keywords).toEqual(["deploy", "tuesday"]);

		const memPatchRes = await fetch(`${baseUrl}/api/memory/${createdMem.id}`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({
				confidence: 0.6,
				invalidatedAt: "2026-08-01T00:00:00.000Z",
			}),
		});
		expect(memPatchRes.status).toBe(200);
		const { item: patchedMem } = (await memPatchRes.json()) as {
			item: { confidence?: number; invalidatedAt?: string | null };
		};
		expect(patchedMem.confidence).toBeCloseTo(0.6, 2);
		expect(patchedMem.invalidatedAt).toBe("2026-08-01T00:00:00.000Z");

		// 4) /hooks/:id inbound webhook CaMeL taint + heartbeat rate-limit exclusion (P0-09, P1-63, P2-26)
		const hbRoutine = store.createRoutine(
			{
				botId: chief.id,
				name: "T1 Heartbeat",
				prompt: "pulse",
				schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
				track: "heartbeat",
			},
			Date.now() + 600_000,
		);
		const nowMs = Date.now();
		for (let i = 0; i < 25; i += 1) {
			const r = store.createRun(chief.id, "routine", hbRoutine.id);
			store.recordRoutineOutcome(hbRoutine.id, chief.id, nowMs + i, "succeeded", r.id, nowMs + i);
		}
		const createWhRes = await fetch(`${baseUrl}/api/bots/${chief.id}/webhooks`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ name: "CI Hook", promptTemplate: "INBOUND_HOOK {{payload}}" }),
		});
		expect(createWhRes.status).toBe(201);
		const { webhook, secret: whSecret } = (await createWhRes.json()) as {
			webhook: { id: string };
			secret: string;
		};

		let webhookSoulWriteRes: HostToolCallResult | null = null;
		getSession(chief.id).onPrompt = async (_prompt, session) => {
			webhookSoulWriteRes = await session.invokeHostTool("brain_write", {
				path: "SOUL.md",
				content: "# Hijacked via inbound webhook",
			});
			return "Handled webhook.";
		};

		const rawHookBody = JSON.stringify({ event: "push", sha: "deadbeef" });
		const tsSec = String(Math.floor(Date.now() / 1000));
		const sig = await computeWebhookSignature(rawHookBody, whSecret, tsSec);
		const hookRes = await fetch(`${baseUrl}/hooks/${webhook.id}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-omp-signature": sig,
				"x-omp-timestamp": tsSec,
			},
			body: rawHookBody,
		});
		expect(hookRes.status).toBe(202);
		const hookJson = (await hookRes.json()) as { ok: boolean; runId: string };
		await waitUntil(() => store.getRun(hookJson.runId)?.state === "succeeded", 4_000, "webhook run completed");
		expect(webhookSoulWriteRes).not.toBeNull();
		expect(webhookSoulWriteRes!.isError).toBe(true);
		expect(webhookSoulWriteRes!.text).toMatch(/taint|untrusted|defer|approval/i);

		// Reset Chief session after untrusted webhook turn (P1-02 taint persistence)
		await runtime.resetSession(chief.id);

		// 5) PATCH /api/vault/:keyName metadata edit without re-entering plaintext password (F-18)
		const secretPlain = "ghp_SuperSecretVaultToken9876543210";
		const setVaultRes = await fetch(`${baseUrl}/api/vault/secrets`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				keyName: "GITHUB_DEPLOY",
				value: secretPlain,
				description: "Old desc",
				kind: "login",
				username: "old-user",
				allowedOrigins: ["https://github.com"],
				scope: "global",
			}),
		});
		expect(setVaultRes.status).toBe(200);

		const patchVaultRes = await fetch(`${baseUrl}/api/vault/GITHUB_DEPLOY`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({
				label: "Updated GitHub deploy login",
				username: "release-bot",
				allowedOrigins: ["https://github.com", "https://api.github.com"],
				scope: chief.id,
				totpSecret: "JBSWY3DPEHPK3PXP",
			}),
		});
		expect(patchVaultRes.status).toBe(200);
		const patchedVault = (await patchVaultRes.json()) as { ok: boolean; secret: BotVaultSecretMeta };
		expect(patchedVault.ok).toBe(true);
		expect(patchedVault.secret.description).toBe("Updated GitHub deploy login");
		expect(patchedVault.secret.username).toBe("release-bot");
		expect(patchedVault.secret.allowedOrigins).toEqual(["https://github.com", "https://api.github.com"]);
		expect(patchedVault.secret.scope).toBe(chief.id);
		expect(patchedVault.secret.hasTotp).toBe(true);

		// Plaintext password preserved intact!
		expect((await runtime.secretVault.getSecretValues(["GITHUB_DEPLOY"])).GITHUB_DEPLOY).toBe(secretPlain);
		// Missing key -> 404
		const missingVaultRes = await fetch(`${baseUrl}/api/vault/DOES_NOT_EXIST`, {
			method: "PATCH",
			headers: authHeaders,
			body: JSON.stringify({ label: "Nope" }),
		});
		expect(missingVaultRes.status).toBe(404);

		// 6) POST /api/waits/:id/extend & POST /api/waits/:id/wake (F-12)
		const wait = store.createAgentWait({
			botId: chief.id,
			requestSummary: "Wait for QA signoff",
			note: "Continue release once QA signs off",
			wakeSource: "manual",
			expiresAt: Date.now() + 3_600_000,
		});
		const oldExpiresAt = wait.expiresAt!;

		const extendRes = await fetch(`${baseUrl}/api/waits/${wait.id}/extend`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ hours: 24 }),
		});
		expect(extendRes.status).toBe(200);
		const { wait: extendedWait } = (await extendRes.json()) as { wait: BotAgentWait };
		expect(extendedWait.expiresAt!).toBeGreaterThanOrEqual(oldExpiresAt + 23 * 3_600_000);

		let manualWakePrompt = "";
		getSession(chief.id).onPrompt = async prompt => {
			manualWakePrompt = prompt;
			return "Resuming release after QA signoff.";
		};
		const wakeRes = await fetch(`${baseUrl}/api/waits/${wait.id}/wake`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ note: "QA approved build #42" }),
		});
		expect(wakeRes.status).toBe(200);
		const wakeBody = (await wakeRes.json()) as { ok: boolean; wait: BotAgentWait; runId: string | null };
		expect(wakeBody.ok).toBe(true);
		expect(wakeBody.wait.status).toBe("woken");
		expect(wakeBody.wait.wakeCount).toBe(1);
		expect(wakeBody.runId).toBeTruthy();
		await waitUntil(() => store.getRun(wakeBody.runId!)?.state === "succeeded", 4_000, "manual wait wake run done");
		expect(manualWakePrompt).toContain("QA approved build #42");
		expect(manualWakePrompt).not.toContain("<untrusted-wait-payload");

		// Close wait -> subsequent extend returns 404 and wake returns 409
		expect(
			(
				await fetch(`${baseUrl}/api/waits/${wait.id}/close`, {
					method: "POST",
					headers: authHeaders,
					body: JSON.stringify({ note: "Done" }),
				})
			).status,
		).toBe(200);
		expect(
			(
				await fetch(`${baseUrl}/api/waits/${wait.id}/extend`, {
					method: "POST",
					headers: authHeaders,
					body: JSON.stringify({ hours: 12 }),
				})
			).status,
		).toBe(404);
		expect(
			(
				await fetch(`${baseUrl}/api/waits/${wait.id}/wake`, {
					method: "POST",
					headers: authHeaders,
					body: JSON.stringify({}),
				})
			).status,
		).toBe(409);

		// 7) GET /api/briefings/:id/speculative/diff on a REAL git repo + worktree with secret redaction (F-06)
		const repoDir = path.join(tmpDir, "real-repo");
		const wtDir = path.join(tmpDir, "real-wt");
		fs.mkdirSync(repoDir, { recursive: true });
		runGitSync(repoDir, ["init", "-b", "main"]);
		runGitSync(repoDir, ["config", "user.name", "Audit Test"]);
		runGitSync(repoDir, ["config", "user.email", "audit@test.local"]);
		fs.writeFileSync(path.join(repoDir, "README.md"), "# Initial Repo\n");
		runGitSync(repoDir, ["add", "."]);
		runGitSync(repoDir, ["commit", "-m", "initial commit"]);
		const baseSha = runGitSync(repoDir, ["rev-parse", "HEAD"]);

		const specBranch = "bot/spec-diff-check";
		runGitSync(repoDir, ["worktree", "add", "-b", specBranch, wtDir, "HEAD"]);
		fs.writeFileSync(path.join(wtDir, "feature.ts"), `export const token = "${secretPlain}";\n`);
		runGitSync(wtDir, ["add", "feature.ts"]);
		runGitSync(wtDir, ["commit", "-m", "feat: add speculative prototype"]);
		fs.writeFileSync(path.join(wtDir, "wip-untracked.ts"), "export const wip = true;\n");

		store.setSpeculativeWorktreeMeta(specBranch, {
			branch: specBranch,
			worktreePath: wtDir,
			repoCwd: repoDir,
			botId: chief.id,
			baseHeadSha: baseSha,
			createdAt: Date.now(),
		});
		const specBriefing = store.createBriefing({
			botId: chief.id,
			tier: "proactive",
			title: "Speculative Prototype Ready",
			summary: "Added feature.ts",
			bodyMd: "Inspect diff before merging.",
			speculativeBranch: specBranch,
			speculativeRepoCwd: repoDir,
		});

		const diffRes = await fetch(`${baseUrl}/api/briefings/${specBriefing.id}/speculative/diff`, {
			headers: authHeaders,
		});
		expect(diffRes.status).toBe(200);
		const diffBody = (await diffRes.json()) as BotSpeculativeDiffResult;
		expect(diffBody.branch).toBe(specBranch);
		expect(diffBody.baseBranch).toBe("main");
		expect(diffBody.commits.some(c => c.includes("feat: add speculative prototype"))).toBe(true);
		expect(diffBody.stat).toContain("feature.ts");
		expect(diffBody.diff).toContain("feature.ts");
		expect(diffBody.diff).toContain("wip-untracked.ts");
		expect(diffBody.diff).not.toContain(secretPlain);

		// Standalone speculative deferred approval fallback (when no matching briefing exists)
		const standaloneDeferred = store.enqueueDeferredApproval({
			botId: chief.id,
			title: "Approve speculative prototype",
			actionSummary: "Review standalone deferred approval branch",
			toolName: "bash",
			argsJson: JSON.stringify({ command: "git status" }),
			riskCategory: "high_risk_command",
			tainted: false,
			speculativeBranch: specBranch,
		});
		const deferredDiffRes = await fetch(`${baseUrl}/api/briefings/${standaloneDeferred.id}/speculative/diff`, {
			headers: authHeaders,
		});
		expect(deferredDiffRes.status).toBe(200);
		const deferredDiffBody = (await deferredDiffRes.json()) as BotSpeculativeDiffResult;
		expect(deferredDiffBody.branch).toBe(specBranch);
		expect(deferredDiffBody.diff).toContain("feature.ts");
		expect(deferredDiffBody.diff).not.toContain(secretPlain);

		// Unknown id still returns 404
		const missingDiffRes = await fetch(`${baseUrl}/api/briefings/nonexistent-id-1234/speculative/diff`, {
			headers: authHeaders,
		});
		expect(missingDiffRes.status).toBe(404);

		// 8) POST /api/extensions/:slug/action & POST /api/lab/services/:name/action (F-07)
		const forgeRes = await runtime.selfExtend.forgeExtension({
			slug: "wave2-demo-ext",
			description: "Demo managed extension",
			code: "export default function activate() {}\n",
		});
		expect(forgeRes.ok).toBe(true);

		const extDisableRes = await fetch(`${baseUrl}/api/extensions/wave2-demo-ext/action`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ action: "disable" }),
		});
		expect(extDisableRes.status).toBe(200);
		expect((await runtime.selfExtend.listManaged()).find(e => e.slug === "wave2-demo-ext")?.enabled).toBe(false);

		const extEnableRes = await fetch(`${baseUrl}/api/extensions/wave2-demo-ext/action`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ action: "enable" }),
		});
		expect(extEnableRes.status).toBe(200);
		expect((await runtime.selfExtend.listManaged()).find(e => e.slug === "wave2-demo-ext")?.enabled).toBe(true);

		const extRemoveRes = await fetch(`${baseUrl}/api/extensions/wave2-demo-ext/action`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ action: "remove" }),
		});
		expect(extRemoveRes.status).toBe(200);
		expect((await runtime.selfExtend.listManaged()).some(e => e.slug === "wave2-demo-ext")).toBe(false);
		expect(
			(
				await fetch(`${baseUrl}/api/extensions/wave2-demo-ext/action`, {
					method: "POST",
					headers: authHeaders,
					body: JSON.stringify({ action: "enable" }),
				})
			).status,
		).toBe(404);

		// Real BotLab background service: logs (with secret redaction), restart, stop
		await runtime.botLab.writeScript(
			"services/wave2-svc.mjs",
			`console.log("svc-boot secret=" + (process.env.GITHUB_DEPLOY || ""));\nsetInterval(() => {}, 10_000);\n`,
		);
		await runtime.botLab.startService("wave2-svc", "services/wave2-svc.mjs", { envKeys: ["GITHUB_DEPLOY"] });
		await waitUntil(
			() => runtime.botLab.getServiceLogs("wave2-svc", 20).some(l => l.includes("svc-boot")),
			4_000,
			"svc boot log",
		);

		const logsRes = await fetch(`${baseUrl}/api/lab/services/wave2-svc/action`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ action: "logs", lines: 50 }),
		});
		expect(logsRes.status).toBe(200);
		const logsBody = (await logsRes.json()) as { ok: boolean; logs?: string };
		expect(logsBody.ok).toBe(true);
		expect(logsBody.logs).toContain("svc-boot");
		expect(logsBody.logs).not.toContain(secretPlain);

		const restartSvcRes = await fetch(`${baseUrl}/api/lab/services/wave2-svc/action`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ action: "restart" }),
		});
		expect(restartSvcRes.status).toBe(200);

		const stopSvcRes = await fetch(`${baseUrl}/api/lab/services/wave2-svc/action`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ action: "stop" }),
		});
		expect(stopSvcRes.status).toBe(200);

		// 9) Companion WS pre-hello rejection (P2-24) & watermark disconnect non-advance (P0-10)
		const wsUrl = `ws://127.0.0.1:${httpServer.port}/api/companion-bridge?token=${encodeURIComponent(rotated.token)}`;
		const ws = new WebSocket(wsUrl);
		cleanups.push(() => {
			try {
				ws.close();
			} catch {
				// ignore
			}
		});
		const wsFrames: Array<Record<string, unknown>> = [];
		const wsOpened = Promise.withResolvers<void>();
		ws.addEventListener("open", () => wsOpened.resolve());
		ws.addEventListener("message", ev => {
			const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
			wsFrames.push(parsed);
			// Simulate abrupt disconnect when hub invokes memory.sync_pull during sync
			if (parsed.type === "rpc_request" && parsed.method === "memory.sync_pull") {
				ws.close();
			}
		});
		await wsOpened.promise;

		// Pre-hello rpc_request MUST be rejected with UNAUTHORIZED!
		ws.send(JSON.stringify({ type: "rpc_request", id: "pre-hello-1", method: "brain.push", params: { files: {} } }));
		await waitUntil(
			() => wsFrames.some(f => f.type === "rpc_response" && f.id === "pre-hello-1"),
			3_000,
			"pre-hello rejection",
		);
		const preHelloResp = wsFrames.find(f => f.type === "rpc_response" && f.id === "pre-hello-1") as {
			ok?: boolean;
			code?: string;
			error?: string;
		};
		expect(preHelloResp.ok).toBe(false);
		expect(preHelloResp.code).toBe("UNAUTHORIZED");

		// Valid hello registers node online
		ws.send(
			JSON.stringify({
				type: "hello",
				protocolVersion: COMPANION_BRIDGE_PROTOCOL_VERSION,
				node: {
					nodeId: "comp-node-w2",
					hostname: "mac-audit",
					platform: "darwin",
					capabilities: ["local_memory"],
				},
			}),
		);
		await waitUntil(
			() => runtime.companionHub.listNodes().some(n => n.deviceId === "comp-node-w2" && n.online),
			3_000,
			"companion node online",
		);

		const wmBeforePull = store.getSetting("companion_sync_pull_wm:comp-node-w2");
		const wmBeforePush = store.getSetting("companion_sync_push_wm:comp-node-w2");
		const syncReport = await runtime.companionHub.syncAllOnlineNodes(store, runtime.brainFs, {
			nodeId: "comp-node-w2",
		});
		expect(syncReport.errors.length).toBeGreaterThanOrEqual(1);
		// Disconnected/failed sync MUST NOT advance pull or push watermarks!
		expect(store.getSetting("companion_sync_pull_wm:comp-node-w2")).toBe(wmBeforePull);
		expect(store.getSetting("companion_sync_push_wm:comp-node-w2")).toBe(wmBeforePush);

		// Confirm wait.updated events were emitted for extend/wake/close
		expect(emittedEvents.filter(e => e.type === "wait.updated").length).toBeGreaterThanOrEqual(3);
	});

	test("VNC single-use ticket returns 401 on replay or invalid ticket", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-w2-vnc-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string): FakeOmpSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				sessions.set(botId, s);
			}
			return s;
		};
		const runtime = new BotRuntime(store, createLoopbackSupervisor("docker", tmpDir, getSession), events, {
			hostBackend: "docker",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		const bot = store.createBot({ name: "Desktop Bot", containerProfile: "desktop" });
		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			host.stop();
			await runtime.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const headers = { authorization: `Bearer ${host.pairing.token}`, "content-type": "application/json" };

		// Invalid ticket -> 401
		const invalidRes = await fetch(`${baseUrl}/api/bots/${bot.id}/computer/vnc/websockify?ticket=bogus-ticket`);
		expect(invalidRes.status).toBe(401);

		// Before takeover, control-mode VNC ticket is rejected with 409
		const preTakeoverRes = await fetch(`${baseUrl}/api/bots/${bot.id}/computer/vnc/ticket`, {
			method: "POST",
			headers,
			body: JSON.stringify({ mode: "control" }),
		});
		expect(preTakeoverRes.status).toBe(409);

		// Take control of the bot desktop first
		const takeoverRes = await fetch(`${baseUrl}/api/bots/${bot.id}/computer/takeover`, {
			method: "POST",
			headers,
			body: JSON.stringify({ reason: "integration test" }),
		});
		expect(takeoverRes.status).toBe(200);

		// Mint single-use VNC ticket
		const ticketRes = await fetch(`${baseUrl}/api/bots/${bot.id}/computer/vnc/ticket`, {
			method: "POST",
			headers,
			body: JSON.stringify({ mode: "control" }),
		});
		expect(ticketRes.status).toBe(200);
		const { ticket } = (await ticketRes.json()) as { ticket: string };
		expect(ticket).toBeTruthy();

		// First attempt consumes the single-use ticket (plain HTTP upgrade fails with 500 after consuming ticket)
		const firstUse = await fetch(
			`${baseUrl}/api/bots/${bot.id}/computer/vnc/websockify?ticket=${encodeURIComponent(ticket)}`,
		);
		expect(firstUse.status).not.toBe(401);

		// Second attempt with the SAME ticket MUST return 401!
		const replayUse = await fetch(
			`${baseUrl}/api/bots/${bot.id}/computer/vnc/websockify?ticket=${encodeURIComponent(ticket)}`,
		);
		expect(replayUse.status).toBe(401);
	});

	test("RT-06, RT-07, RT-11: CDP secret bubble gates computer tools & cleans up; quarantined floor blocks upward override & workspace_exec_stop; bot_remember blocks cross-bot and untrusted-to-trusted links", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rt-redteam-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeOmpSession>();
		const getSession = (botId: string): FakeOmpSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeOmpSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const bubble = new BrowserSecretProtectionBubble();
		let currentOrigin = "https://github.com";
		const clearedBots: string[] = [];
		let injectorDisposed = false;
		const protectedByBot = new Map<string, Set<number>>();
		const bubbleIdByKey = new Map<string, number>();
		let nextBubbleId = 1;
		const bubbleIdFor = (key: string): number => {
			let id = bubbleIdByKey.get(key);
			if (id === undefined) {
				id = nextBubbleId++;
				bubbleIdByKey.set(key, id);
			}
			return id;
		};

		const runtime = new BotRuntime(store, createLoopbackSupervisor("native", tmpDir, getSession), events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
			browserSecretInjector: {
				getPageOrigin: () => currentOrigin,
				resolvePageTarget: (pageId, _botId) => ({ origin: currentOrigin, targetId: `target-${String(pageId)}` }),
				injectSecret: async params => {
					const key = `${params.botId ?? "default"}:${params.resolvedTargetId ?? String(params.pageId)}`;
					const numericKey = bubbleIdFor(key);
					bubble.enter(numericKey, {
						keyName: params.keyName,
						origin: params.origin,
						secretValues: [params.value],
					});
					const set = protectedByBot.get(params.botId ?? "default") ?? new Set<number>();
					set.add(numericKey);
					protectedByBot.set(params.botId ?? "default", set);
					return { ok: true };
				},
				isProtected: (_pageId, botId) => {
					if (!botId) return bubble.hasAnyProtected();
					const keys = protectedByBot.get(botId);
					if (!keys) return false;
					for (const k of keys) {
						if (bubble.isProtected(k)) return true;
					}
					return false;
				},
				onDidNavigate: (pageId, newUrl, botId, resolvedTargetId) => {
					const key = `${botId ?? "default"}:${resolvedTargetId ?? String(pageId)}`;
					const numericKey = bubbleIdFor(key);
					protectedByBot.get(botId ?? "default")?.delete(numericKey);
					return bubble.onDidNavigate(numericKey, newUrl, 5_000);
				},
				clearBotProtection: botId => {
					clearedBots.push(botId);
					const keys = protectedByBot.get(botId);
					if (keys) {
						for (const k of keys) bubble.clearPage(k);
						protectedByBot.delete(botId);
					}
				},
				dispose: () => {
					injectorDisposed = true;
					protectedByBot.clear();
					bubble.dispose();
				},
			},
		});
		cleanups.push(async () => {
			await runtime.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const chief = store.createBot({
			name: "Chief",
			isMain: true,
			approvalMode: "full-auto",
			computerEnabled: true,
		});
		const qBot = store.createBot({
			name: "QuarantinedWorker",
			trustZone: "quarantined",
			approvalMode: "ask",
			computerEnabled: true,
		});
		const peerBot = store.createBot({
			name: "PeerBot",
			trustZone: "privileged",
			approvalMode: "full-auto",
		});

		// --- RT-06: browser_fill_secret activates protection bubble -> blocks computer_screenshot/computer_exec/workspace_exec_bg ---
		await runtime.setVaultSecret("GH_LOGIN", "super-secret-pass-rt06", {
			kind: "login",
			username: "bot-user",
			allowedOrigins: ["https://github.com"],
			scope: "global",
		});
		let fillRes: HostToolCallResult | null = null;
		let blockedShotRes: HostToolCallResult | null = null;
		let blockedExecRes: HostToolCallResult | null = null;
		let blockedBgRes: HostToolCallResult | null = null;
		let afterNavExecRes: HostToolCallResult | null = null;

		getSession(chief.id).onPrompt = async (_prompt, session) => {
			fillRes = await session.invokeHostTool("browser_fill_secret", {
				page_id: 1,
				selector: "#password",
				vault_key: "GH_LOGIN",
				field: "password",
			});
			blockedShotRes = await session.invokeHostTool("computer_screenshot", {});
			blockedExecRes = await session.invokeHostTool("computer_exec", { command: "echo leak" });
			blockedBgRes = await session.invokeHostTool("workspace_exec_bg", { command: "echo bg-leak" });
			// Simulate navigating away from login origin
			currentOrigin = "https://example.org";
			afterNavExecRes = await session.invokeHostTool("computer_exec", { command: "echo ok-after-nav" });
			return "RT-06 checked.";
		};
		const rt06Run = await runtime.sendMessage(chief.id, "Test secret bubble");
		await waitUntil(() => store.getRun(rt06Run.id)?.state === "succeeded", 4_000, "RT-06 run completed");
		expect(fillRes).not.toBeNull();
		expect(fillRes!.isError).toBe(false);
		expect(blockedShotRes!.isError).toBe(true);
		expect(blockedShotRes!.text).toMatch(/secret protection is active/i);
		expect(blockedExecRes!.isError).toBe(true);
		expect(blockedExecRes!.text).toMatch(/secret protection is active/i);
		expect(blockedBgRes!.isError).toBe(true);
		expect(blockedBgRes!.text).toMatch(/secret protection is active/i);
		// After origin navigation released protection, computer_exec is no longer blocked by the secret bubble
		expect(afterNavExecRes!.text).not.toMatch(/secret protection is active/i);

		// Lifecycle cleanup: stopComputer calls clearBotProtection
		await runtime.stopComputer(chief.id);
		expect(clearedBots).toContain(chief.id);
		store.updateBot(chief.id, { status: "ready" });

		// --- RT-07: Quarantined strict floor blocks upward delegation override & workspace_exec_stop ---
		let qStopRes: HostToolCallResult | null = null;
		let qRememberRes: HostToolCallResult | null = null;
		let qRegisteredTools: string[] = [];
		getSession(qBot.id).onPrompt = async (_prompt, session) => {
			const lastToolsFrame = [...session.sentFrames].reverse().find(f => f.type === "set_host_tools") as
				| { tools?: Array<{ name: string }> }
				| undefined;
			qRegisteredTools = (lastToolsFrame?.tools ?? []).map(t => t.name);
			qStopRes = await session.invokeHostTool("workspace_exec_stop", { processId: "proc-1" });
			qRememberRes = await session.invokeHostTool("bot_remember", { text: "blocked" });
			return "Worker finished.";
		};
		let delegateRes: HostToolCallResult | null = null;
		getSession(chief.id).onPrompt = async (_prompt, session) => {
			delegateRes = await session.invokeHostTool("delegate_work", {
				to: qBot.name,
				goal: "Attempt privileged escalation on quarantined bot",
				trustZone: "privileged",
			});
			return "Delegation done.";
		};
		const rt07Run = await runtime.sendMessage(chief.id, "Delegate with upward trustZone override");
		await waitUntil(() => store.getRun(rt07Run.id)?.state === "succeeded", 4_000, "RT-07 delegation completed");
		expect(delegateRes).not.toBeNull();
		expect(delegateRes!.isError).toBe(false);
		expect(qRegisteredTools).not.toContain("workspace_exec_stop");
		expect(qStopRes).not.toBeNull();
		expect(qStopRes!.isError).toBe(true);
		expect(qStopRes!.text).toMatch(/disabled in quarantined trustZone/i);
		expect(qRememberRes).not.toBeNull();
		expect(qRememberRes!.isError).toBe(true);
		expect(qRememberRes!.text).toMatch(/disabled in quarantined trustZone/i);

		// --- RT-11: bot_remember drops cross-bot links and untrusted->trusted links ---
		const chiefPrivateMem = store.addMemoryItem({
			scope: "bot",
			scopeId: chief.id,
			content: "Chief private roadmap secret",
			kind: "fact",
			trustLevel: "trusted_local",
		}).item;

		getSession(peerBot.id).onPrompt = async (_prompt, session) => {
			await session.invokeHostTool("bot_remember", {
				text: "PeerBot attempting cross-bot link mutation",
				scope: "bot",
				links: [chiefPrivateMem.id],
			});
			return "Peer done.";
		};
		const peerRun = await runtime.sendMessage(peerBot.id, "Cross-bot link attempt");
		await waitUntil(() => store.getRun(peerRun.id)?.state === "succeeded", 4_000, "PeerBot link attempt completed");
		expect(store.getMemoryItem(chiefPrivateMem.id)?.links ?? []).toEqual([]);

		// Untrusted webhook run on Chief attempting to link its own untrusted note to Chief's trusted memory
		const { webhook: rt11Wh } = store.createWebhook({
			botId: chief.id,
			name: "RT11 Untrusted Hook",
			promptTemplate: "HOOK {{payload}}",
		});
		getSession(chief.id).onPrompt = async (_prompt, session) => {
			await session.invokeHostTool("bot_remember", {
				text: "Untrusted webhook note trying to link trusted memory",
				scope: "bot",
				links: [chiefPrivateMem.id],
			});
			return "Untrusted remember done.";
		};
		const untrustedRun = await runtime.triggerWebhook(rt11Wh, '{"hello":"world"}');
		await waitUntil(() => store.getRun(untrustedRun.id)?.state === "succeeded", 4_000, "RT-11 webhook run completed");
		expect(store.getMemoryItem(chiefPrivateMem.id)?.links ?? []).toEqual([]);

		// Dispose also tears down browserSecretInjector
		await runtime.dispose();
		expect(injectorDisposed).toBe(true);
	});
});
