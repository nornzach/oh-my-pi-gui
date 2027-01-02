import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
	BotDoctorHealResult,
	BotDoctorReport,
	BotEvent,
	BotExecutiveSettings,
	BotExternalVaultProviderStatus,
	BotMemoryItem,
	BotMessage,
	BotWebhookTestResult,
} from "../../shared/bot-protocol";
import { NativeHostSupervisor } from "./native-supervisor";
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

class FakeExecConnection implements ExecSession {
	readonly #onFrame: (frame: Record<string, unknown>) => void;
	readonly #controller: FakeExecSession;
	readonly #toolWaiters = new Map<string, (res: { text: string; isError: boolean }) => void>();
	#toolSeq = 0;
	currentModel: string;

	constructor(controller: FakeExecSession, onFrame: (frame: Record<string, unknown>) => void, initialModel = "") {
		this.#controller = controller;
		this.#onFrame = onFrame;
		this.currentModel = initialModel;
		queueMicrotask(() => onFrame({ type: "ready" }));
	}

	emit(frame: Record<string, unknown>): void {
		this.#onFrame(frame);
	}

	invokeHostTool(toolName: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
		const callId = `htc-${++this.#toolSeq}`;
		const deferred = Promise.withResolvers<{ text: string; isError: boolean }>();
		this.#toolWaiters.set(callId, deferred.resolve);
		this.emit({ type: "host_tool_call", id: callId, toolName, arguments: args });
		return deferred.promise;
	}

	send(frame: object): void {
		const rec = frame as Record<string, unknown>;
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
		if (type === "set_model" && id) {
			const provider = typeof rec.provider === "string" ? rec.provider : "";
			const modelId = typeof rec.modelId === "string" ? rec.modelId : "";
			if (provider && modelId) {
				this.currentModel = `${provider}/${modelId}`;
			}
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: {} }));
			return;
		}
		if (type === "get_state" && id) {
			queueMicrotask(() =>
				this.emit({ type: "response", id, success: true, data: { sessionFile: "/tmp/w4-e2e.jsonl" } }),
			);
			return;
		}
		if (type === "get_session_stats" && id) {
			queueMicrotask(() => this.emit({ type: "response", id, success: true, data: { totalTokens: 0, cost: 0 } }));
			return;
		}
		if (type === "prompt" && id) {
			const msg = typeof rec.message === "string" ? rec.message : "";
			this.#controller.receivedPrompts.push(msg);
			queueMicrotask(() => {
				this.emit({ type: "response", id, success: true, data: {} });
				void Promise.resolve()
					.then(async () => {
						const reply = (await this.#controller.onPrompt?.(msg, this)) ?? "Wave 4 OK";
						this.emit({
							type: "message_end",
							message: {
								role: "assistant",
								content: [{ type: "text", text: reply }],
							},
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
		this.#controller.closeCount += 1;
	}
}

class FakeExecSession {
	onPrompt?: (prompt: string, session: FakeExecConnection) => Promise<string> | string;
	readonly receivedPrompts: string[] = [];
	closeCount = 0;

	spawnConnection(onFrame: (frame: Record<string, unknown>) => void, initialModel = ""): FakeExecConnection {
		return new FakeExecConnection(this, onFrame, initialModel);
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

function createHybridNativeSupervisor(
	dataDir: string,
	getSession: (botId: string) => FakeExecSession,
): { supervisor: BotHostSupervisor; nativeSup: NativeHostSupervisor } {
	const nativeSup = new NativeHostSupervisor({
		dataDir,
		agentDir: path.join(dataDir, "agent"),
	});
	const supervisor: BotHostSupervisor = {
		backend: "native",
		workspaceDirFor: botId => nativeSup.workspaceDirFor(botId),
		createContainer: bot => nativeSup.createContainer(bot),
		getContainer: botId => nativeSup.getContainer(botId),
		startContainer: botId => nativeSup.startContainer(botId),
		stopContainer: botId => nativeSup.stopContainer(botId),
		restartContainer: botId => nativeSup.restartContainer(botId),
		recreateContainer: (bot, opts) => nativeSup.recreateContainer(bot, opts),
		getContainerStats: botId => nativeSup.getContainerStats(botId),
		deleteContainer: botId => nativeSup.deleteContainer(botId),
		command: (botId, args, stdinOrOptions, options) => nativeSup.command(botId, args, stdinOrOptions, options),
		listFiles: (botId, p) => nativeSup.listFiles(botId, p),
		readFile: (botId, p) => nativeSup.readFile(botId, p),
		writeFile: (botId, p, content) => nativeSup.writeFile(botId, p, content),
		deleteFile: (botId, p, opts) => nativeSup.deleteFile(botId, p, opts),
		mkdir: (botId, p) => nativeSup.mkdir(botId, p),
		renameFile: (botId, fromPath, toPath) => nativeSup.renameFile(botId, fromPath, toPath),
		syncSeed: botId => nativeSup.syncSeed(botId),
		fetchVncAsset: (botId, assetPath) => nativeSup.fetchVncAsset(botId, assetPath),
		openVncSocket: botId => nativeSup.openVncSocket(botId),
		openTerminal: (botId, opts, cbs) => nativeSup.openTerminal(botId, opts, cbs),
		connectExec: async (bot, _token, onFrame) => getSession(bot.id).spawnConnection(onFrame, bot.model),
		dispose: () => nativeSup.dispose(),
	};
	return { supervisor, nativeSup };
}

describe("Wave 4 live loopback BotHostServer integration", () => {
	test("P4-06 redaction, P4-09 CJK FTS5 + conflicts, P4-11 brief delta + SOUL main-only invalidation, P4-12/P4-13 longevity, attach_file, Doctor, Vault Providers, Omnichannel WS config, and testWebhook payload", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-w4-live-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const emittedEvents: BotEvent[] = [];
		events.subscribe(ev => emittedEvents.push(ev));

		const sessions = new Map<string, FakeExecSession>();
		const getSession = (botId: string): FakeExecSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeExecSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const { supervisor, nativeSup } = createHybridNativeSupervisor(tmpDir, getSession);
		const runtime = new BotRuntime(store, supervisor, events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			host.stop();
			await runtime.dispose();
			await nativeSup.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const headers = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};

		const chief = store.ensureChiefBot();
		store.updateBot(chief.id, { status: "ready" });
		const specialist = await runtime.createBot({
			name: "Analyst",
			role: "Data Analyst",
			instructions: "Analyze reports cleanly",
		});
		store.updateBot(specialist.id, { status: "ready" });

		// 1) P4-09: CJK FTS5 recall + bot_remember possibleConflicts + GET /api/memory?includeInvalidated=true&kind=...
		const initialCjkMem = store.addMemoryItem({
			scope: "bot",
			scopeId: chief.id,
			content: "生产数据库主库部署在上海机房",
			kind: "fact",
			keywords: ["数据库", "上海机房"],
		});

		type ToolResult = { text: string; isError: boolean };
		const memResults: { conflict?: ToolResult; supersede?: ToolResult } = {};
		getSession(chief.id).onPrompt = async (_prompt, conn) => {
			memResults.conflict = await conn.invokeHostTool("bot_remember", {
				text: "不再使用上海机房，生产数据库主库已迁移到新加坡机房",
				scope: "bot",
				kind: "fact",
				keywords: ["数据库", "上海机房", "新加坡机房"],
			});
			memResults.supersede = await conn.invokeHostTool("bot_remember", {
				text: "生产数据库主库最新位置：新加坡机房",
				scope: "bot",
				kind: "fact",
				supersedes_id: initialCjkMem.item.id,
			});
			return "Memory updated";
		};
		const memRun = await runtime.sendMessage(chief.id, "更新数据库机房记录");
		await waitUntil(() => store.getRun(memRun.id)?.state === "succeeded", 4_000, "memory conflict run");

		expect(memResults.conflict).toBeDefined();
		expect(memResults.conflict?.isError).toBe(false);
		const parsedConflict = JSON.parse(memResults.conflict!.text) as {
			action: string;
			possibleConflicts?: Array<{ id: string; content: string }>;
		};
		expect(parsedConflict.possibleConflicts?.some(c => c.id === initialCjkMem.item.id)).toBe(true);
		expect(memResults.supersede?.isError).toBe(false);

		// CJK query via HTTP GET /api/memory?q=上海机房&kind=fact&includeInvalidated=true
		const activeMemRes = await fetch(`${baseUrl}/api/memory?q=${encodeURIComponent("新加坡机房")}&kind=fact`, {
			headers,
		});
		expect(activeMemRes.status).toBe(200);
		const activeMemJson = (await activeMemRes.json()) as { items: BotMemoryItem[] };
		expect(activeMemJson.items.some(i => i.content.includes("新加坡机房"))).toBe(true);
		expect(activeMemJson.items.every(i => !i.invalidatedAt)).toBe(true);

		const allMemRes = await fetch(
			`${baseUrl}/api/memory?scope=bot&scopeId=${encodeURIComponent(chief.id)}&kind=fact&includeInvalidated=true`,
			{ headers },
		);
		expect(allMemRes.status).toBe(200);
		const allMemJson = (await allMemRes.json()) as { items: BotMemoryItem[] };
		expect(allMemJson.items.some(i => i.id === initialCjkMem.item.id && Boolean(i.invalidatedAt))).toBe(true);

		// 2) P4-11: Consecutive DM turns delta/hash-gate <situational-brief> + SOUL.md only invalidates Chief
		getSession(specialist.id).onPrompt = async () => "Specialist warm";
		const specRun = await runtime.sendMessage(specialist.id, "Warm up specialist");
		await waitUntil(() => store.getRun(specRun.id)?.state === "succeeded", 4_000, "specialist warm run");

		getSession(chief.id).onPrompt = async () => "Chief turn 2";
		const dmRun2 = await runtime.sendMessage(chief.id, "Quick follow-up question");
		await waitUntil(() => store.getRun(dmRun2.id)?.state === "succeeded", 4_000, "chief dm turn 2");
		const chiefPrompts = getSession(chief.id).receivedPrompts;
		expect(chiefPrompts.length).toBeGreaterThanOrEqual(2);
		expect(chiefPrompts[0]).toContain("<situational-brief>");
		expect(chiefPrompts[1]).toContain("<situational-brief-delta ");
		expect(chiefPrompts[1]).not.toContain("<situational-brief>\n");

		const chiefClosesBefore = getSession(chief.id).closeCount;
		const specClosesBefore = getSession(specialist.id).closeCount;
		await runtime.writeBrainFile("SOUL.md", "# Chief Soul\nStay sharp and concise.\n", {
			allowProtectedSoul: true,
		});
		expect(getSession(chief.id).closeCount).toBeGreaterThan(chiefClosesBefore);
		expect(getSession(specialist.id).closeCount).toBe(specClosesBefore);

		// 3) P4-06: omp_sessions(read) scrubs both Vault secrets and regex API keys
		const vaultLeak = "W4VaultSessionSecret778899";
		await runtime.setVaultSecret("PROD_DB_PASS", vaultLeak, { scope: "global" });
		const fakeSessionRel = "/data/.omp/agent/sessions/sess-p406.jsonl";
		const nativeSessionsDir = nativeSup.sessionDirFor(chief.id);
		fs.mkdirSync(nativeSessionsDir, { recursive: true });
		fs.writeFileSync(
			path.join(nativeSessionsDir, "sess-p406.jsonl"),
			`${JSON.stringify({
				type: "message",
				timestamp: new Date().toISOString(),
				message: {
					role: "user",
					content: [
						{
							type: "text",
							text: `Connect using ${vaultLeak} and key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789`,
						},
					],
				},
			})}\n`,
		);
		const sessReadBox: { res?: ToolResult } = {};
		getSession(chief.id).onPrompt = async (_prompt, conn) => {
			sessReadBox.res = await conn.invokeHostTool("omp_sessions", {
				action: "read",
				session_path: fakeSessionRel,
			});
			return "Session read";
		};
		const sessReadRun = await runtime.sendMessage(chief.id, "Read past session");
		await waitUntil(() => store.getRun(sessReadRun.id)?.state === "succeeded", 4_000, "omp_sessions read run");
		expect(sessReadBox.res?.isError).toBe(false);
		expect(sessReadBox.res?.text).not.toContain(vaultLeak);
		expect(sessReadBox.res?.text).not.toContain("sk-ant-api03-");

		// 4) #94 §5: attach_file host tool attaches workspace artifacts to finalized assistant reply + rejects .env/symlinks
		const wsDir = runtime.workspaceDirFor(chief.id);
		expect(wsDir).toBeTruthy();
		if (!wsDir) throw new Error("missing native workspaceDir");
		fs.writeFileSync(path.join(wsDir, "weekly-report.md"), "# Weekly Report\n- All green\n");
		fs.writeFileSync(
			path.join(wsDir, "chart.svg"),
			'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>',
		);
		fs.writeFileSync(path.join(wsDir, ".env"), "TOP_SECRET=1\n");
		const outsideFile = path.join(tmpDir, "outside-escape.txt");
		fs.writeFileSync(outsideFile, "NOPE");
		fs.symlinkSync(outsideFile, path.join(wsDir, "escape.txt"));

		const attachBox: {
			env?: ToolResult;
			symlink?: ToolResult;
			md?: ToolResult;
			svg?: ToolResult;
		} = {};
		getSession(chief.id).onPrompt = async (_prompt, conn) => {
			attachBox.env = await conn.invokeHostTool("attach_file", { path: ".env" });
			attachBox.symlink = await conn.invokeHostTool("attach_file", { path: "escape.txt" });
			attachBox.md = await conn.invokeHostTool("attach_file", {
				path: "weekly-report.md",
				caption: "Weekly Report",
			});
			attachBox.svg = await conn.invokeHostTool("attach_file", { path: "chart.svg" });
			return "Attached your weekly report and chart.";
		};
		const attachRun = await runtime.sendMessage(chief.id, "Send me the weekly report");
		await waitUntil(() => store.getRun(attachRun.id)?.state === "succeeded", 4_000, "attach_file run");
		expect(attachBox.env?.isError).toBe(true);
		expect(attachBox.symlink?.isError).toBe(true);
		expect(attachBox.md?.isError).toBe(false);
		expect(attachBox.svg?.isError).toBe(false);

		const assistantMsg = store
			.listMessages(chief.id)
			.find((m: BotMessage) => m.runId === attachRun.id && m.role === "assistant");
		expect(assistantMsg?.attachments?.length).toBe(2);
		const mdAtt = assistantMsg?.attachments?.find(a => a.name === "weekly-report.md");
		const svgAtt = assistantMsg?.attachments?.find(a => a.name === "chart.svg");
		expect(mdAtt?.mimeType).toBe("text/markdown");
		expect(mdAtt?.path).toBe("/data/workspace/weekly-report.md");
		expect(svgAtt?.kind).toBe("image");
		expect(svgAtt?.mimeType).toBe("image/svg+xml");
		expect(svgAtt?.previewUrl?.startsWith("data:image/svg+xml;base64,")).toBe(true);

		// Verify remote file download route serves the attached file path cleanly
		const dlRes = await fetch(`${baseUrl}/api/bots/${chief.id}/files?path=${encodeURIComponent(mdAtt!.path!)}`, {
			headers,
		});
		expect(dlRes.status).toBe(200);
		expect(await dlRes.text()).toContain("# Weekly Report");

		// 5) P4-12 & P4-13: paused war-room survives pruneOldData; deleteMessage unlinks unreferenced attachment; sweepOrphanFiles cleans aged files
		const grp = runtime.createGroup({ name: "Prune Check Group", memberIds: [chief.id, specialist.id] });
		const oldNow = Date.now() - 45 * 24 * 60 * 60_000;
		const pausedSess = store.createGroupSession({
			groupId: grp.id,
			groupName: grp.name,
			topic: "Long paused war-room",
			participantIds: [chief.id, specialist.id],
			status: "paused",
			maxRounds: 3,
			startedAt: oldNow,
		});
		const concludedSess = store.createGroupSession({
			groupId: grp.id,
			groupName: grp.name,
			topic: "Old concluded war-room",
			participantIds: [chief.id, specialist.id],
			status: "concluded",
			maxRounds: 2,
			startedAt: oldNow,
			endedAt: oldNow + 60_000,
		});
		const pruneRes = store.pruneOldData(30);
		expect(pruneRes.groupSessions).toBeGreaterThanOrEqual(1);
		expect(store.getGroupSession(pausedSess.id)?.status).toBe("paused");
		expect(store.getGroupSession(concludedSess.id)).toBeNull();

		// Unlink staged attachment when message is deleted
		const attDir = path.join(wsDir, "attachments");
		fs.mkdirSync(attDir, { recursive: true });
		const stagedFile = path.join(attDir, "del-me.txt");
		fs.writeFileSync(stagedFile, "temporary upload");
		const deletableMsg = store.addMessage(chief.id, "user", "delete this", null, {
			attachments: [
				{
					id: "att-del-1",
					kind: "file",
					name: "del-me.txt",
					mimeType: "text/plain",
					size: 16,
					path: "/data/workspace/attachments/del-me.txt",
				},
			],
		});
		runtime.deleteMessage(chief.id, deletableMsg.id);
		await waitUntil(() => !fs.existsSync(stagedFile), 2_000, "staged attachment unlinked on deleteMessage");

		// Sweep old unreferenced session & attachment
		const oldSessionsDir = path.join(tmpDir, "sessions");
		fs.mkdirSync(oldSessionsDir, { recursive: true });
		const oldJsonl = path.join(oldSessionsDir, "ancient.jsonl");
		fs.writeFileSync(oldJsonl, '{"old":true}\n');
		const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60_000);
		fs.utimesSync(oldJsonl, oldDate, oldDate);

		const oldOrphanAtt = path.join(attDir, "ancient-orphan.txt");
		fs.writeFileSync(oldOrphanAtt, "orphan bytes");
		fs.utimesSync(oldOrphanAtt, oldDate, oldDate);

		const swept = await runtime.sweepOrphanFiles({ retainDays: 30 });
		expect(swept.deletedSessions).toBeGreaterThanOrEqual(1);
		expect(swept.deletedAttachments).toBeGreaterThanOrEqual(1);
		expect(fs.existsSync(oldJsonl)).toBe(false);
		expect(fs.existsSync(oldOrphanAtt)).toBe(false);

		// 6) #94 §5: Health Doctor GET /api/doctor & POST /api/doctor/heal
		const staleLockDir = path.join(path.dirname(wsDir), "browser-profile");
		fs.mkdirSync(staleLockDir, { recursive: true });
		const staleLockFile = path.join(staleLockDir, "SingletonLock");
		fs.writeFileSync(staleLockFile, "stale");

		const doctorRes = await fetch(`${baseUrl}/api/doctor`, { headers });
		expect(doctorRes.status).toBe(200);
		const doctorReport = (await doctorRes.json()) as BotDoctorReport;
		expect(doctorReport.hostMode).toBe("remote");
		expect(doctorReport.hostBackend).toBe("native");
		const lockCheck = doctorReport.checks.find(c => c.id === "stale_locks");
		expect(lockCheck?.status).toBe("warn");
		expect(lockCheck?.healAction).toBe("clear_stale_locks");

		const healRes = await fetch(`${baseUrl}/api/doctor/heal`, {
			method: "POST",
			headers,
			body: JSON.stringify({ action: "clear_stale_locks" }),
		});
		expect(healRes.status).toBe(200);
		const healJson = (await healRes.json()) as BotDoctorHealResult;
		expect(healJson.ok).toBe(true);
		expect(fs.existsSync(staleLockFile)).toBe(false);
		expect(healJson.report?.checks.find(c => c.id === "stale_locks")?.status).toBe("ok");

		const walHealRes = await fetch(`${baseUrl}/api/doctor/heal`, {
			method: "POST",
			headers,
			body: JSON.stringify({ action: "wal_checkpoint" }),
		});
		expect(walHealRes.status).toBe(200);

		const badHealRes = await fetch(`${baseUrl}/api/doctor/heal`, {
			method: "POST",
			headers,
			body: JSON.stringify({ action: "drop_tables" }),
		});
		expect(badHealRes.status).toBe(400);

		// 7) #94 §4: External Vault Providers GET /api/vault/providers & PUT /api/vault/providers/:id
		const providersRes = await fetch(`${baseUrl}/api/vault/providers`, { headers });
		expect(providersRes.status).toBe(200);
		const providersJson = (await providersRes.json()) as { providers: BotExternalVaultProviderStatus[] };
		expect(providersJson.providers.map(p => p.id).sort()).toEqual(["1password", "bitwarden"]);

		const putProviderRes = await fetch(`${baseUrl}/api/vault/providers/1password`, {
			method: "PUT",
			headers,
			body: JSON.stringify({
				enabled: true,
				vault: "TeamOps",
				serviceAccountToken: "ops_secret_service_token_999",
				binaryPath: "/nonexistent/op-test-bin",
			}),
		});
		expect(putProviderRes.status).toBe(200);
		const putProviderBody = await putProviderRes.text();
		expect(putProviderBody).not.toContain("ops_secret_service_token_999");
		const putProviderJson = JSON.parse(putProviderBody) as { ok: boolean; provider: BotExternalVaultProviderStatus };
		expect(putProviderJson.ok).toBe(true);
		expect(putProviderJson.provider.id).toBe("1password");
		expect(putProviderJson.provider.enabled).toBe(true);
		expect(putProviderJson.provider.vault).toBe("TeamOps");
		expect(putProviderJson.provider.hasToken).toBe(true);

		const badProviderRes = await fetch(`${baseUrl}/api/vault/providers/unknown`, {
			method: "PUT",
			headers,
			body: JSON.stringify({ enabled: true }),
		});
		expect(badProviderRes.status).toBe(400);

		// 8) #94 §1 Omnichannel WS config persistence + secret masking + #95 item 7 testWebhook custom payload
		const execPatchRes = await fetch(`${baseUrl}/api/executive-settings`, {
			method: "PUT",
			headers,
			body: JSON.stringify({
				messagingChannels: [
					{
						id: "slack-ws-1",
						kind: "slack",
						name: "Ops Slack",
						enabled: false,
						mode: "socket",
						appToken: "xapp-1-secret-token",
						botToken: "xoxb-secret-token",
						allowedChannelIds: ["C12345"],
						allowedUserIds: ["U999"],
					},
					{
						id: "discord-gw-1",
						kind: "discord",
						name: "Ops Discord",
						enabled: false,
						mode: "gateway",
						botToken: "discord-bot-secret",
						intents: 37376,
						allowedChannelIds: ["987654321"],
					},
					{
						id: "feishu-ws-1",
						kind: "feishu",
						name: "Lark Bot",
						enabled: false,
						mode: "ws",
						appId: "cli_abc123",
						appSecret: "feishu-app-secret-xyz",
						domain: "lark",
						allowedUserIds: ["ou_123"],
					},
				],
			}),
		});
		expect(execPatchRes.status).toBe(200);
		const execPatchRaw = await execPatchRes.text();
		expect(execPatchRaw).not.toContain("xapp-1-secret-token");
		expect(execPatchRaw).not.toContain("xoxb-secret-token");
		expect(execPatchRaw).not.toContain("discord-bot-secret");
		expect(execPatchRaw).not.toContain("feishu-app-secret-xyz");
		const execSettings = JSON.parse(execPatchRaw) as { settings: BotExecutiveSettings };
		const slackPub = execSettings.settings.messagingChannels.find(c => c.id === "slack-ws-1");
		const discordPub = execSettings.settings.messagingChannels.find(c => c.id === "discord-gw-1");
		const feishuPub = execSettings.settings.messagingChannels.find(c => c.id === "feishu-ws-1");
		expect(slackPub?.mode).toBe("socket");
		expect(slackPub?.appTokenConfigured).toBe(true);
		expect(slackPub?.botTokenConfigured).toBe(true);
		expect(discordPub?.mode).toBe("gateway");
		expect(discordPub?.intents).toBe(37376);
		expect(feishuPub?.mode).toBe("ws");
		expect(feishuPub?.domain).toBe("lark");
		expect(feishuPub?.appSecretConfigured).toBe(true);

		const liveChannels = store.getChannelConfigs();
		expect(liveChannels.length).toBe(3);

		// #95 item 7: POST /api/webhooks/:id/test forwards custom payload into testWebhook()
		const { webhook: testWh } = store.createWebhook({
			botId: chief.id,
			name: "Custom Payload Hook",
			promptTemplate: "DEPLOY_EVENT: {{payload}}",
		});
		let seenWebhookPrompt = "";
		getSession(chief.id).onPrompt = async prompt => {
			seenWebhookPrompt = prompt;
			return "Webhook custom payload handled";
		};
		const whTestRes = await fetch(`${baseUrl}/api/webhooks/${testWh.id}/test`, {
			method: "POST",
			headers,
			body: JSON.stringify({ payload: { customEvent: "wave4_smoke", count: 42 } }),
		});
		expect(whTestRes.status).toBe(200);
		const whTestJson = (await whTestRes.json()) as BotWebhookTestResult;
		expect(whTestJson.ok).toBe(true);
		expect(whTestJson.runId).toBeTruthy();
		await waitUntil(() => store.getRun(whTestJson.runId!)?.state === "succeeded", 4_000, "testWebhook custom run");
		expect(seenWebhookPrompt).toContain("wave4_smoke");
		expect(seenWebhookPrompt).toContain("42");
	});

	test("RT4-04, RT4-05b, RT4-08, RT4-09: vault provider canonical keys & pre-persist validation; attach_file blocks auth.json/SOUL.md + Docker symlink check; indented now:/relative-age brief delta; recursive native session sweep & live Docker /tmp/omp-bg protection", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-w4-rt4-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeExecSession>();
		const getSession = (botId: string): FakeExecSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeExecSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const { supervisor, nativeSup } = createHybridNativeSupervisor(tmpDir, getSession);
		const runtime = new BotRuntime(store, supervisor, events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			host.stop();
			await runtime.dispose();
			await nativeSup.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const headers = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};
		const chief = store.ensureChiefBot();
		store.updateBot(chief.id, { status: "ready" });

		// --- RT4-04: Reject flag-injecting vault BEFORE persisting, and pass canonical `vault` / `sessionToken` ---
		const badVaultRes = await fetch(`${baseUrl}/api/vault/providers/1password`, {
			method: "PUT",
			headers,
			body: JSON.stringify({ enabled: true, vault: "--flag-inject" }),
		});
		expect(badVaultRes.status).toBe(400);
		expect(store.getExternalVaultProviderConfigs()["1password"]).toBeUndefined();

		// Executable fake `op` & `bw` scripts verifying `--vault TeamOps` and `BW_SESSION` env actually arrive!
		const fakeBinDir = path.join(tmpDir, "fake-bin");
		fs.mkdirSync(fakeBinDir, { recursive: true });
		const fakeOp = path.join(fakeBinDir, "op-mock.sh");
		const opLog = path.join(tmpDir, "op-args.log");
		fs.writeFileSync(
			fakeOp,
			`#!/bin/sh\necho "$*" >> "${opLog}"\nif [ "$1" = "whoami" ]; then echo '{"email":"ops@example.com"}'; exit 0; fi\nif [ "$1" = "item" ]; then echo '[]'; exit 0; fi\nexit 0\n`,
			{ mode: 0o755 },
		);
		const fakeBw = path.join(fakeBinDir, "bw-mock.sh");
		const bwLog = path.join(tmpDir, "bw-env.log");
		fs.writeFileSync(
			fakeBw,
			`#!/bin/sh\necho "BW_SESSION=\${BW_SESSION:-MISSING}" >> "${bwLog}"\nif [ "$1" = "status" ]; then echo '{"status":"unlocked"}'; exit 0; fi\nexit 0\n`,
			{ mode: 0o755 },
		);

		const opPut = await fetch(`${baseUrl}/api/vault/providers/1password`, {
			method: "PUT",
			headers,
			body: JSON.stringify({
				enabled: true,
				binaryPath: fakeOp,
				vault: "TeamOps",
				serviceAccountToken: "ops_tok_abc",
			}),
		});
		expect(opPut.status).toBe(200);
		const bwPut = await fetch(`${baseUrl}/api/vault/providers/bitwarden`, {
			method: "PUT",
			headers,
			body: JSON.stringify({
				enabled: true,
				binaryPath: fakeBw,
				sessionToken: "bw_session_secret_42",
			}),
		});
		expect(bwPut.status).toBe(200);
		const bwPutJson = (await bwPut.json()) as { provider: BotExternalVaultProviderStatus };
		expect(bwPutJson.provider.available).toBe(true);
		expect(fs.readFileSync(bwLog, "utf8")).toContain("BW_SESSION=bw_session_secret_42");

		// Trigger listLoginsForOrigin on registered 1Password provider so `--vault TeamOps` is verified!
		await runtime.secretVault.listLoginsForOrigin("https://example.com");
		expect(fs.readFileSync(opLog, "utf8")).toContain("--vault TeamOps");

		// --- RT4-05b: Native sensitive filenames (auth.json, SOUL.md, mcp.json) blocked + Docker symlink script rejects escape ---
		const wsDir = runtime.workspaceDirFor(chief.id)!;
		fs.mkdirSync(wsDir, { recursive: true });
		fs.writeFileSync(path.join(wsDir, "auth.json"), '{"token":"secret"}');
		fs.writeFileSync(path.join(wsDir, "SOUL.md"), "# Soul");
		fs.writeFileSync(path.join(wsDir, "mcp.json"), "{}");

		type ToolResult = { text: string; isError: boolean };
		const sensBox: { auth?: ToolResult; soul?: ToolResult; mcp?: ToolResult } = {};
		getSession(chief.id).onPrompt = async (_prompt, conn) => {
			sensBox.auth = await conn.invokeHostTool("attach_file", { path: "auth.json" });
			sensBox.soul = await conn.invokeHostTool("attach_file", { path: "SOUL.md" });
			sensBox.mcp = await conn.invokeHostTool("attach_file", { path: "mcp.json" });
			return "Checked sensitive files";
		};
		const sensRun = await runtime.sendMessage(chief.id, "Check sensitive attach_file guards");
		await waitUntil(() => store.getRun(sensRun.id)?.state === "succeeded", 4_000, "sensitive attach run");
		expect(sensBox.auth?.isError).toBe(true);
		expect(sensBox.soul?.isError).toBe(true);
		expect(sensBox.mcp?.isError).toBe(true);

		// Docker backend attach_file MUST run in-container realpath/symlink check & reject exit code 4 BEFORE readFile!
		const dockerCommands: string[][] = [];
		let dockerReadFileCalled = false;
		const dockerSessions = new Map<string, FakeExecSession>();
		const getDockerSession = (botId: string): FakeExecSession => {
			let s = dockerSessions.get(botId);
			if (!s) {
				s = new FakeExecSession();
				dockerSessions.set(botId, s);
			}
			return s;
		};
		const dockerSup: BotHostSupervisor = {
			...supervisor,
			backend: "docker",
			command: async (_botId, args) => {
				dockerCommands.push(args);
				if (args[2]?.includes("realpath -e")) {
					return { stdout: "", stderr: "", exitCode: 4 };
				}
				return { stdout: "0", stderr: "", exitCode: 0 };
			},
			readFile: async () => {
				dockerReadFileCalled = true;
				return new Uint8Array([1, 2, 3]);
			},
			connectExec: async (bot, _token, onFrame) => getDockerSession(bot.id).spawnConnection(onFrame),
		};
		const dockerStore = new BotStore(path.join(tmpDir, "docker-rt4.db"));
		const dockerRuntime = new BotRuntime(dockerStore, dockerSup, new BotEventBus(), {
			hostBackend: "docker",
			dataDir: path.join(tmpDir, "docker-data"),
			forkOmpRpcSupported: false,
		});
		cleanups.push(async () => {
			await dockerRuntime.dispose();
			dockerStore.close();
		});
		const dockerChief = dockerStore.ensureChiefBot();
		dockerStore.updateBot(dockerChief.id, { status: "ready" });
		dockerStore.setComputer({ ...dockerStore.getComputer(dockerChief.id), state: "running" });

		const dockerAttachBox: { symlinkEscape?: ToolResult } = {};
		getDockerSession(dockerChief.id).onPrompt = async (_prompt, conn) => {
			dockerAttachBox.symlinkEscape = await conn.invokeHostTool("attach_file", { path: "export/secret.txt" });
			return "Docker checked";
		};
		const dockerRun = await dockerRuntime.sendMessage(dockerChief.id, "Attach symlinked file in docker");
		await waitUntil(() => dockerStore.getRun(dockerRun.id)?.state === "succeeded", 4_000, "docker attach run");
		expect(dockerAttachBox.symlinkEscape?.isError).toBe(true);
		expect(dockerAttachBox.symlinkEscape?.text).toMatch(/refuses symlinks/i);
		expect(dockerReadFileCalled).toBe(false);

		// Also verify RT4-09 Docker sweep checks `.exit` and `/proc/[0-9]*/fd/*` instead of blind rm
		await dockerRuntime.sweepOrphanFiles({ retainDays: 30 });
		const bgSweepCmd = dockerCommands.find(c => c[2]?.includes("omp-bg-*"));
		expect(bgSweepCmd?.[2]).toContain(".exit");
		expect(bgSweepCmd?.[2]).toContain("/proc/[0-9]*/fd/*");

		// --- RT4-08: Indented `  now:` & relative ages still hash-match across minute boundaries ---
		const origDateNow = Date.now;
		let fakeNow = origDateNow();
		Date.now = () => fakeNow;
		try {
			// Seed an active group so `active=Xm ago` appears in Chief's <situational-brief>
			runtime.createGroup({ name: "Delta Group", memberIds: [chief.id] });
			const chiefSess = getSession(chief.id);
			const promptsBefore = chiefSess.receivedPrompts.length;
			chiefSess.onPrompt = async () => "Delta reply";

			// Advance past 15m from earlier run so turn 1 is guaranteed to emit a fresh full <situational-brief>
			fakeNow += 20 * 60_000;
			const r1 = await runtime.sendMessage(chief.id, "First turn at minute 0");
			await waitUntil(() => store.getRun(r1.id)?.state === "succeeded", 4_000, "delta turn 1");
			// Advance wall clock by 2 minutes so `  now: ...` and `active=` relative ages change while staying < 15m!
			fakeNow += 2 * 60_000;
			const r2 = await runtime.sendMessage(chief.id, "Second turn at minute 2");
			await waitUntil(() => store.getRun(r2.id)?.state === "succeeded", 4_000, "delta turn 2");
			const prompts = chiefSess.receivedPrompts.slice(promptsBefore);
			expect(prompts[0]).toContain("<situational-brief>");
			expect(prompts[0]).toMatch(/^[ \t]+now:/m);
			expect(prompts[1]).toContain("<situational-brief-delta ");
			expect(prompts[1]).not.toContain("<situational-brief>\n");
		} finally {
			Date.now = origDateNow;
		}

		// --- RT4-09: Native sweepOrphanFiles recurses into `<dataDir>/sessions/<botId>/*.jsonl` & spares active sessions ---
		const nestedSessDir = nativeSup.sessionDirFor(chief.id);
		fs.mkdirSync(nestedSessDir, { recursive: true });
		const nestedOld = path.join(nestedSessDir, "nested-ancient.jsonl");
		const nestedActive = path.join(nestedSessDir, "nested-active.jsonl");
		fs.writeFileSync(nestedOld, '{"old":1}\n');
		fs.writeFileSync(nestedActive, '{"active":1}\n');
		const ancientDate = new Date(Date.now() - 40 * 24 * 60 * 60_000);
		fs.utimesSync(nestedOld, ancientDate, ancientDate);
		fs.utimesSync(nestedActive, ancientDate, ancientDate);
		store.setSetting(`session_file:${chief.id}:chat`, nestedActive);

		const nestedSweep = await runtime.sweepOrphanFiles({ retainDays: 30 });
		expect(nestedSweep.deletedSessions).toBeGreaterThanOrEqual(1);
		expect(fs.existsSync(nestedOld)).toBe(false);
		expect(fs.existsSync(nestedActive)).toBe(true);
	});

	test("Bug #2 parity: sub-bots created via create_bot and swarm_fanout inherit parent fallbackModels and post-failover active working model", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-w4-failover-inherit-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const sessions = new Map<string, FakeExecSession>();
		const getSession = (botId: string): FakeExecSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeExecSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const { supervisor, nativeSup } = createHybridNativeSupervisor(tmpDir, getSession);
		const runtime = new BotRuntime(store, supervisor, events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
			modelCooldownMs: 60_000,
		});
		cleanups.push(async () => {
			await runtime.dispose();
			await nativeSup.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const chief = store.ensureChiefBot();
		store.updateBot(chief.id, {
			status: "ready",
			model: "stepfun/broken-401",
			fallbackModels: ["anthropic/claude-sonnet-4-6", "openai/gpt-4o", "anthropic/claude-sonnet-4-6"],
		});

		// 1) Pre-failover inheritance: inherits parent fallbackModels (deduplicated, excluding own primary)
		// and respects explicit fallbackModels: [] opt-out.
		type ToolResult = { text: string; isError: boolean };
		const preBox: { inherited?: ToolResult; explicit?: ToolResult; optOut?: ToolResult } = {};
		getSession(chief.id).onPrompt = async (_prompt, conn) => {
			preBox.inherited = await conn.invokeHostTool("create_bot", {
				name: "PreFailoverWorker",
				role: "Worker",
				instructions: "Do work",
			});
			preBox.explicit = await conn.invokeHostTool("create_bot", {
				name: "ExplicitModelWorker",
				role: "Worker",
				instructions: "Do work",
				model: "openai/gpt-4o",
			});
			preBox.optOut = await conn.invokeHostTool("create_bot", {
				name: "OptOutWorker",
				role: "Worker",
				instructions: "Do work",
				fallbackModels: [],
			});
			return "Created pre-failover workers";
		};
		const preRun = await runtime.sendMessage(chief.id, "Spawn pre-failover workers");
		await waitUntil(() => store.getRun(preRun.id)?.state === "succeeded", 4_000, "pre-failover run");
		expect(preBox.inherited?.isError).toBe(false);
		expect(preBox.explicit?.isError).toBe(false);
		expect(preBox.optOut?.isError).toBe(false);

		const preWorker = store.listBots().find(b => b.name === "PreFailoverWorker");
		expect(preWorker?.model).toBe("stepfun/broken-401");
		expect(preWorker?.fallbackModels).toEqual(["anthropic/claude-sonnet-4-6", "openai/gpt-4o"]);

		const explicitWorker = store.listBots().find(b => b.name === "ExplicitModelWorker");
		expect(explicitWorker?.model).toBe("openai/gpt-4o");
		expect(explicitWorker?.fallbackModels).toEqual(["anthropic/claude-sonnet-4-6"]);

		const optOutWorker = store.listBots().find(b => b.name === "OptOutWorker");
		expect(optOutWorker?.model).toBe("stepfun/broken-401");
		expect(optOutWorker?.fallbackModels ?? []).toEqual([]);

		// 2) Real HTTP 401 on Chief primary -> fails over to anthropic/claude-sonnet-4-6 ->
		// both create_bot and swarm_fanout (fresh workers + twin clones) inherit the active working model
		// and remaining backup fallbacks instead of slamming into broken stepfun/broken-401!
		const postBox: { created?: ToolResult; swarm?: ToolResult } = {};
		const observedWorkerModels = new Map<string, string[]>();
		getSession(chief.id).onPrompt = async (_prompt, conn) => {
			if (conn.currentModel === "stepfun/broken-401") {
				throw new Error("HTTP 401 Unauthorized: invalid stepfun API key");
			}
			postBox.created = await conn.invokeHostTool("create_bot", {
				name: "PostFailoverPersistent",
				role: "Engineer",
				instructions: "Build cleanly",
			});
			postBox.swarm = await conn.invokeHostTool("swarm_fanout", {
				tasks: [
					{ name: "SwarmInherited", goal: "Task on working fallback model" },
					{ name: "SwarmExplicit", model: "openai/gpt-4o", goal: "Task on explicit model" },
				],
				on_complete: "none",
				auto_retire: false,
			});
			return `Done on ${conn.currentModel}`;
		};

		// Register default handler for spawned swarm workers to fail if they ever touch stepfun/broken-401
		const origConnectExec = supervisor.connectExec;
		supervisor.connectExec = async (bot, token, onFrame, onClose, extraEnv) => {
			if (bot.id !== chief.id) {
				getSession(bot.id).onPrompt = async (_prompt, conn) => {
					const list = observedWorkerModels.get(bot.name) ?? [];
					list.push(conn.currentModel);
					observedWorkerModels.set(bot.name, list);
					if (conn.currentModel === "stepfun/broken-401") {
						throw new Error("HTTP 401 Unauthorized: sub-bot hit broken primary!");
					}
					return `Sub-bot ${bot.name} succeeded on ${conn.currentModel}`;
				};
			}
			return await origConnectExec(bot, token, onFrame, onClose, extraEnv);
		};

		const failoverRun = await runtime.sendMessage(chief.id, "Trigger 401 failover and spawn sub-bots");
		await waitUntil(() => store.getRun(failoverRun.id)?.state === "succeeded", 5_000, "chief failover run");
		expect(postBox.created?.isError).toBe(false);
		expect(postBox.swarm?.isError).toBe(false);

		const postPersistent = store.listBots().find(b => b.name === "PostFailoverPersistent");
		expect(postPersistent?.model).toBe("anthropic/claude-sonnet-4-6");
		expect(postPersistent?.fallbackModels).toEqual(["openai/gpt-4o"]);

		const swarmInherited = store.listBots().find(b => b.name === "SwarmInherited");
		expect(swarmInherited?.model).toBe("anthropic/claude-sonnet-4-6");
		expect(swarmInherited?.fallbackModels).toEqual(["openai/gpt-4o"]);

		const swarmExplicit = store.listBots().find(b => b.name === "SwarmExplicit");
		expect(swarmExplicit?.model).toBe("openai/gpt-4o");
		expect(swarmExplicit?.fallbackModels).toEqual(["anthropic/claude-sonnet-4-6"]);

		// Verify spawned swarm workers completed cleanly without ever hitting 401!
		await waitUntil(
			() =>
				store.listRuns(swarmInherited!.id).some(r => r.state === "succeeded") &&
				store.listRuns(swarmExplicit!.id).some(r => r.state === "succeeded"),
			5_000,
			"spawned swarm workers succeeded",
		);
		expect(observedWorkerModels.get("SwarmInherited")).toEqual(["anthropic/claude-sonnet-4-6"]);
		expect(observedWorkerModels.get("SwarmExplicit")).toEqual(["openai/gpt-4o"]);

		// 3) Subsequent Chief run while stepfun/broken-401 is still in cooldown pre-emptively uses
		// anthropic/claude-sonnet-4-6 and still propagates that active working model to newly spawned sub-bots.
		const cooldownBox: { created?: ToolResult } = {};
		getSession(chief.id).onPrompt = async (_prompt, conn) => {
			if (conn.currentModel === "stepfun/broken-401") {
				throw new Error("Should not have tried cooled-down primary");
			}
			cooldownBox.created = await conn.invokeHostTool("create_bot", {
				name: "CooldownWorker",
				role: "Helper",
				instructions: "Assist",
			});
			return `Cooldown ok on ${conn.currentModel}`;
		};
		const cooldownRun = await runtime.sendMessage(chief.id, "Spawn while primary is cooling down");
		await waitUntil(() => store.getRun(cooldownRun.id)?.state === "succeeded", 4_000, "cooldown run");
		expect(cooldownBox.created?.isError).toBe(false);

		const cooldownWorker = store.listBots().find(b => b.name === "CooldownWorker");
		expect(cooldownWorker?.model).toBe("anthropic/claude-sonnet-4-6");
		expect(cooldownWorker?.fallbackModels).toEqual(["openai/gpt-4o"]);
	});

	test("Wave 5 UX-C02/C03/C04/D09/D13: clear channel filters, reject $0 spend cap, validate Native workDir & isolate Docker workDir, auto-unarchive group on human send, and 409 clearGroupMessages during active/paused War-Room", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-w5-ux-"));
		const store = new BotStore(path.join(tmpDir, "bot-host.db"));
		const events = new BotEventBus();
		const emitted: BotEvent[] = [];
		events.subscribe(ev => emitted.push(ev));
		const sessions = new Map<string, FakeExecSession>();
		const getSession = (botId: string): FakeExecSession => {
			let s = sessions.get(botId);
			if (!s) {
				s = new FakeExecSession();
				sessions.set(botId, s);
			}
			return s;
		};

		const { supervisor, nativeSup } = createHybridNativeSupervisor(tmpDir, getSession);
		const runtime = new BotRuntime(store, supervisor, events, {
			hostBackend: "native",
			dataDir: tmpDir,
			forkOmpRpcSupported: false,
		});
		const host = new BotHostServer(store, runtime);
		const httpServer = host.start(0, "127.0.0.1");
		cleanups.push(async () => {
			host.stop();
			await runtime.dispose();
			await nativeSup.dispose();
			store.close();
			fs.rmSync(tmpDir, { recursive: true, force: true });
		});

		const baseUrl = `http://127.0.0.1:${httpServer.port}`;
		const headers = {
			authorization: `Bearer ${host.pairing.token}`,
			"content-type": "application/json",
		};
		const chief = store.ensureChiefBot();
		store.updateBot(chief.id, { status: "ready" });

		// --- UX-C02: PUT /api/executive-settings clears channel filters/allowlists/minTier/intents cleanly ---
		const setCh = await fetch(`${baseUrl}/api/executive-settings`, {
			method: "PUT",
			headers,
			body: JSON.stringify({
				messagingChannels: [
					{
						id: "disc-w5",
						kind: "discord",
						name: "W5 Discord",
						enabled: false,
						mode: "gateway",
						botToken: "disc-tok",
						intents: 37376,
						botIds: [chief.id],
						eventTypes: ["approval"],
						minTier: "proactive",
						allowedChannelIds: ["C1"],
						allowedUserIds: ["U1"],
					},
				],
			}),
		});
		expect(setCh.status).toBe(200);
		const clearCh = await fetch(`${baseUrl}/api/executive-settings`, {
			method: "PUT",
			headers,
			body: JSON.stringify({
				messagingChannels: [
					{
						id: "disc-w5",
						kind: "discord",
						name: "W5 Discord",
						enabled: false,
						mode: "gateway",
						intents: null,
						botIds: [],
						eventTypes: [],
						minTier: null,
						allowedChannelIds: [],
						allowedUserIds: [],
					},
				],
			}),
		});
		expect(clearCh.status).toBe(200);
		const clearedSettings = (await clearCh.json()) as { settings: BotExecutiveSettings };
		const discAfter = clearedSettings.settings.messagingChannels.find(c => c.id === "disc-w5");
		expect(discAfter?.intents).toBeUndefined();
		expect(discAfter?.botIds).toBeUndefined();
		expect(discAfter?.eventTypes).toBeUndefined();
		expect(discAfter?.minTier).toBeUndefined();
		expect(discAfter?.allowedChannelIds).toBeUndefined();
		expect(discAfter?.allowedUserIds).toBeUndefined();

		// --- UX-C03: PATCH /api/workspace-settings rejects 0 spend cap with 400 ---
		const zeroCap = await fetch(`${baseUrl}/api/workspace-settings`, {
			method: "PATCH",
			headers,
			body: JSON.stringify({ dailySpendCapUsd: 0 }),
		});
		expect(zeroCap.status).toBe(400);

		// --- UX-C04 (Native): POST/PATCH bots & groups reject relative / '~' / root workDir with HTTP 400 ---
		const validNativeDir = path.join(tmpDir, "valid-project");
		fs.mkdirSync(validNativeDir, { recursive: true });

		for (const badDir of ["relative/path", "~", "/"]) {
			const badBot = await fetch(`${baseUrl}/api/bots`, {
				method: "POST",
				headers,
				body: JSON.stringify({ name: "BadDirBot", workDir: badDir }),
			});
			expect(badBot.status).toBe(400);

			const badPatch = await fetch(`${baseUrl}/api/bots/${chief.id}`, {
				method: "PATCH",
				headers,
				body: JSON.stringify({ workDir: badDir }),
			});
			expect(badPatch.status).toBe(400);

			const badGrp = await fetch(`${baseUrl}/api/groups`, {
				method: "POST",
				headers,
				body: JSON.stringify({ name: "BadDirGroup", memberIds: [chief.id], workDir: badDir }),
			});
			expect(badGrp.status).toBe(400);
		}
		const okBot = await fetch(`${baseUrl}/api/bots`, {
			method: "POST",
			headers,
			body: JSON.stringify({ name: "GoodDirBot", workDir: validNativeDir }),
		});
		expect(okBot.status).toBe(201);

		// --- UX-C04 (Docker): updateBot({ workDir }) does NOT recycle warm session on Docker backend ---
		const dockerSessions = new Map<string, FakeExecSession>();
		const getDockerSession = (botId: string): FakeExecSession => {
			let s = dockerSessions.get(botId);
			if (!s) {
				s = new FakeExecSession();
				dockerSessions.set(botId, s);
			}
			return s;
		};
		const dockerSup: BotHostSupervisor = {
			...supervisor,
			backend: "docker",
			connectExec: async (bot, _token, onFrame) => getDockerSession(bot.id).spawnConnection(onFrame, bot.model),
		};
		const dockerStore = new BotStore(path.join(tmpDir, "docker-c04.db"));
		const dockerRuntime = new BotRuntime(dockerStore, dockerSup, new BotEventBus(), {
			hostBackend: "docker",
			dataDir: path.join(tmpDir, "docker-c04-data"),
			forkOmpRpcSupported: false,
		});
		cleanups.push(async () => {
			await dockerRuntime.dispose();
			dockerStore.close();
		});
		const dChief = dockerStore.ensureChiefBot();
		dockerStore.updateBot(dChief.id, { status: "ready" });
		getDockerSession(dChief.id).onPrompt = async () => "Warm";
		const dWarm = await dockerRuntime.sendMessage(dChief.id, "Warm docker session");
		await waitUntil(() => dockerStore.getRun(dWarm.id)?.state === "succeeded", 4_000, "docker warm");
		const closesBefore = getDockerSession(dChief.id).closeCount;
		await dockerRuntime.updateBot(dChief.id, { workDir: "/Users/zach/host-only-repo" });
		expect(getDockerSession(dChief.id).closeCount).toBe(closesBefore);

		// --- UX-D09: Explicit human message to archived group auto-unarchives it ---
		const grp = runtime.createGroup({ name: "Archived Team", memberIds: [chief.id] });
		runtime.archiveGroup(grp.id, true);
		expect(store.getGroup(grp.id)?.archived).toBe(true);
		getSession(chief.id).onPrompt = async () => "Back online!";
		const sendArchRes = await fetch(`${baseUrl}/api/groups/${grp.id}/messages`, {
			method: "POST",
			headers,
			body: JSON.stringify({ content: "Wake up team" }),
		});
		expect(sendArchRes.status).toBe(201);
		expect(store.getGroup(grp.id)?.archived).toBe(false);
		expect(emitted.some(e => e.type === "group.updated" && e.group.id === grp.id && e.group.archived === false)).toBe(
			true,
		);

		// --- UX-D13: POST /api/groups/:id/clear returns HTTP 409 while War-Room is running or paused ---
		const pausedSess = store.createGroupSession({
			groupId: grp.id,
			groupName: grp.name,
			topic: "Active discussion",
			participantIds: [chief.id],
			status: "paused",
			maxRounds: 3,
		});
		const clearBlockedRes = await fetch(`${baseUrl}/api/groups/${grp.id}/clear`, {
			method: "POST",
			headers,
		});
		expect(clearBlockedRes.status).toBe(409);
		expect(store.listGroupMessages(grp.id).length).toBeGreaterThan(0);

		store.updateGroupSession(pausedSess.id, { status: "concluded", endedAt: Date.now() });
		const clearOkRes = await fetch(`${baseUrl}/api/groups/${grp.id}/clear`, {
			method: "POST",
			headers,
		});
		expect(clearOkRes.status).toBe(200);
		expect(store.listGroupMessages(grp.id).length).toBe(0);
	});
});
