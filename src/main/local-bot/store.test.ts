import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSecretEnvelope, type SafeStorageLike } from "../../shared/bot-core/secret-envelope";
import { LocalBotStore } from "./store";

const stores: LocalBotStore[] = [];

function createMemoryStore(): LocalBotStore {
	const store = new LocalBotStore(":memory:");
	stores.push(store);
	return store;
}

afterEach(() => {
	while (stores.length > 0) {
		stores.pop()?.close();
	}
});

describe("LocalBotStore", () => {
	it("auto-bootstraps a Chief bot once and preserves it on subsequent calls", () => {
		const store = createMemoryStore();
		const workRoot = path.join(os.tmpdir(), "omp-local-bot-test");

		const chief = store.ensureChiefBot(workRoot);
		expect(chief.isMain).toBe(true);
		expect(chief.name).toBe("Chief");
		expect(chief.avatarShape).toBe("squircle");
		expect(chief.pinned).toBe(true);

		const messages = store.listMessages(chief.id);
		expect(messages).toHaveLength(1);
		expect(messages[0]?.role).toBe("assistant");

		const second = store.ensureChiefBot(workRoot);
		expect(second.id).toBe(chief.id);
		expect(store.listBots()).toHaveLength(1);
	});

	it("aligns Chief instructions and welcome message to the GUI language without touching customized bots (#159)", () => {
		const workRoot = path.join(os.tmpdir(), "omp-local-bot-lang-test");

		// 1. English UI bootstraps English Chief instructions and English welcome message.
		const enStore = createMemoryStore();
		const enChief = enStore.ensureChiefBot(workRoot, "en");
		expect(enChief.instructions).toContain("## Role (Personal Chief of Staff)");
		expect(enChief.instructions).not.toContain("你是用户的");
		const enMsgs = enStore.listMessages(enChief.id);
		expect(enMsgs).toHaveLength(1);
		expect(enMsgs[0]?.content).toContain("Hi, I'm **Chief**");

		// 2. Existing untouched Chinese Chief (upgrading from <=v1.13.2) auto-aligns when opened in English UI
		//    and switches cleanly back and forth via syncChiefLanguage().
		const legacyStore = createMemoryStore();
		const zhChief = legacyStore.ensureChiefBot(workRoot, "zh");
		expect(zhChief.instructions).toContain("你是用户的");
		expect(legacyStore.listMessages(zhChief.id)[0]?.content).toContain("你好，我是 **Chief**");

		const upgradedToEn = legacyStore.ensureChiefBot(workRoot, "en");
		expect(upgradedToEn.instructions).toContain("## Role (Personal Chief of Staff)");
		expect(legacyStore.listMessages(zhChief.id)[0]?.content).toContain("Hi, I'm **Chief**");

		const switchedToKo = legacyStore.syncChiefLanguage("ko");
		expect(switchedToKo.message?.content).toContain("안녕하세요");

		// 3. Customized instructions or active conversations are NEVER overwritten on language change.
		legacyStore.updateBot(zhChief.id, { instructions: "Custom English instructions only" });
		legacyStore.addMessage(zhChief.id, "user", "Let's start working", null, { source: "chat" });
		const afterCustom = legacyStore.syncChiefLanguage("zh");
		expect(afterCustom.bot).toBeUndefined();
		expect(afterCustom.message).toBeUndefined();
		expect(legacyStore.getBot(zhChief.id)?.instructions).toBe("Custom English instructions only");
		expect(legacyStore.listMessages(zhChief.id)[0]?.content).toContain("안녕하세요");
	});

	it("groups messages by run start time so queued replies follow their turn", async () => {
		const store = createMemoryStore();
		const bot = store.createBot({ name: "Worker", avatar: "WK" });
		const run1 = store.createRun(bot.id, "message");
		await new Promise(resolve => setTimeout(resolve, 5));
		const run2 = store.createRun(bot.id, "message");

		store.addMessage(bot.id, "user", "First question", run1.id, { source: "chat" });
		store.addMessage(bot.id, "user", "Second question", run2.id, { source: "chat" });
		store.addMessage(bot.id, "assistant", "First answer", run1.id, { source: "chat" });
		store.addMessage(bot.id, "assistant", "Second answer", run2.id, { source: "chat" });

		const ordered = store.listMessages(bot.id);
		expect(ordered.map(m => m.content)).toEqual([
			"First question",
			"First answer",
			"Second question",
			"Second answer",
		]);
	});

	it("stores tool steps, groups, and sequential #W delegations", () => {
		const store = createMemoryStore();
		const chief = store.createBot({ name: "Chief", isMain: true });
		const researcher = store.createBot({ name: "Researcher" });
		const run = store.createRun(chief.id, "message");

		const step = store.createToolStep(chief.id, run.id, "read", { path: "README.md" });
		expect(step.state).toBe("running");
		const finished = store.finishToolStep(step.id, true, "Read 24 lines");
		expect(finished?.state).toBe("succeeded");
		expect(finished?.outputPreview).toBe("Read 24 lines");

		const group = store.createGroup({
			name: "Core Squad",
			notice: "Release planning",
			memberIds: [chief.id, researcher.id],
			adminBotId: chief.id,
			mode: "admin",
		});
		expect(store.listGroups().map(g => g.id)).toContain(group.id);
		store.addGroupMessage(group.id, "user", null, "@Researcher check logs", [researcher.id], "invite");
		expect(store.listGroupMessages(group.id)).toHaveLength(1);

		const d1 = store.createDelegation(chief.id, researcher.id, "Inspect logs");
		const d2 = store.createDelegation(chief.id, researcher.id, "Draft notes");
		expect(d1.workRef).toBe("W1");
		expect(d2.workRef).toBe("W2");
		const done = store.updateDelegation(d1.id, { state: "done", result: "Logs clean" });
		expect(done?.state).toBe("done");
		expect(done?.result).toBe("Logs clean");
	});

	it("cleans session_file settings on bot/group delete, reconciles adminBotId, and enforces bounded listGroupMessages (R8)", () => {
		const store = createMemoryStore();
		const chief = store.createBot({ name: "Chief", isMain: true });
		const ops = store.createBot({ name: "Ops" });
		const group = store.createGroup({
			name: "Squad",
			memberIds: [chief.id, ops.id],
			adminBotId: ops.id,
			mode: "admin",
		});

		store.setSetting(`session_file:${ops.id}:chat`, "/tmp/ops-chat.jsonl");
		store.setSetting(`session_file:${chief.id}:group:${group.id}`, "/tmp/chief-group.jsonl");

		// Removing adminBotId from memberIds via updateGroup reconciles adminBotId to remaining member.
		const updatedGroup = store.updateGroup(group.id, { memberIds: [chief.id] });
		expect(updatedGroup?.adminBotId).toBe(chief.id);

		// Deleting a bot cleans its session_file:* keys.
		store.deleteBot(ops.id);
		expect(store.getSetting(`session_file:${ops.id}:chat`)).toBeNull();

		// listGroupMessages without groupId respects small limit instead of returning 30.
		for (let i = 0; i < 6; i += 1) {
			store.addGroupMessage(group.id, "user", null, `msg-${i}`);
		}
		expect(store.listGroupMessages(undefined, 3)).toHaveLength(3);

		// Deleting a group cleans session_file:*:group:<id>.
		store.deleteGroup(group.id);
		expect(store.getSetting(`session_file:${chief.id}:group:${group.id}`)).toBeNull();
	});

	it("batches queued logs with immediate flush on listLogs, caps per-bot logs at 500, and computes index-backed listTargetSummaries", async () => {
		const store = createMemoryStore();
		const bot = store.createBot({ name: "Worker", avatar: "WK" });
		const group = store.createGroup({
			name: "Ops Group",
			memberIds: [bot.id],
			adminBotId: bot.id,
			mode: "admin",
		});

		// Queue 510 log lines rapidly without awaiting timers; listLogs must flush and prune to 500.
		const flushedIds: string[] = [];
		for (let i = 0; i < 510; i++) {
			store.queueLog(bot.id, "error", `stderr line ${i}`, null, entry => flushedIds.push(entry.id), 1000 + i);
		}
		const logs = store.listLogs(bot.id, 500);
		expect(flushedIds).toHaveLength(510);
		expect(logs).toHaveLength(500);
		expect(logs[0]?.message).toBe("stderr line 509");

		// Insert >100 historical messages to exercise the 80-row recent index window in listTargetSummaries.
		const run = store.createRun(bot.id, "message");
		for (let i = 0; i < 109; i++) {
			store.addMessage(bot.id, i % 2 === 0 ? "user" : "assistant", `dm-${i}`, run.id);
			store.addGroupMessage(group.id, i % 2 === 0 ? "user" : "bot", i % 2 === 0 ? null : bot.id, `gm-${i}`);
		}
		const cursorBeforeReply = Date.now();
		store.markTargetRead(`bot:${bot.id}`, cursorBeforeReply);
		await delay(5);
		store.addMessage(bot.id, "assistant", "dm-109", run.id);
		store.addGroupMessage(group.id, "bot", bot.id, "gm-109");

		const summaries = store.listTargetSummaries();
		expect(summaries[`bot:${bot.id}`]?.lastPreview).toBe("dm-109");
		expect(summaries[`bot:${bot.id}`]?.unreadCount).toBe(1);
		expect(summaries[`group:${group.id}`]?.lastPreview).toBe("gm-109");
	});

	it("falls back past LIMIT 5 when >5 trailing hidden stub messages exist and trims NBSP/ideographic space stubs", async () => {
		const store = createMemoryStore();
		const bot = store.createBot({ name: "Worker", avatar: "WK" });
		const group = store.createGroup({
			name: "Stub Group",
			memberIds: [bot.id],
			adminBotId: bot.id,
			mode: "admin",
		});
		const run = store.createRun(bot.id, "message");
		const realDm = store.addMessage(bot.id, "assistant", "Real earlier DM reply", run.id);
		const realGroup = store.addGroupMessage(
			group.id,
			"bot",
			bot.id,
			"Real earlier group reply",
			[],
			"visible",
			run.id,
		);
		store.markTargetRead(`bot:${bot.id}`, realDm.createdAt);
		store.markTargetRead(`group:${group.id}`, realGroup.createdAt);
		await delay(5);

		// Add 7 trailing hidden stubs including NBSP (\u00A0) and ideographic space (\u3000) variants.
		const stubTexts = ["...", "  ", "\u00A0\u00A0", "\u3000", "——", "\u00A0…\u3000", "!"];
		for (const stub of stubTexts) {
			store.addMessage(bot.id, "assistant", stub, run.id);
			store.addGroupMessage(group.id, "bot", bot.id, stub, [], "visible", run.id);
		}

		const summaries = store.listTargetSummaries();
		expect(summaries[`bot:${bot.id}`]?.lastPreview).toBe("Real earlier DM reply");
		expect(summaries[`bot:${bot.id}`]?.lastMessageAt).toBe(realDm.createdAt);
		expect(summaries[`bot:${bot.id}`]?.unreadCount).toBe(0);

		expect(summaries[`group:${group.id}`]?.lastPreview).toBe("Real earlier group reply");
		expect(summaries[`group:${group.id}`]?.lastMessageAt).toBe(realGroup.createdAt);
		expect(summaries[`group:${group.id}`]?.unreadCount).toBe(0);
	});

	it("listUsageRuns joins bot & routine metadata, filters by sinceMs, and omits empty queued runs", () => {
		const store = createMemoryStore();
		const chief = store.ensureChiefBot("/tmp/work");
		const now = Date.now();

		// Finished run with token usage
		const usedRun = store.createRun(chief.id, "message");
		store.updateRun(usedRun.id, {
			state: "succeeded",
			startedAt: now - 10_000,
			endedAt: now - 5_000,
			model: "claude-sonnet-4-6",
			provider: "anthropic",
			inputTokens: 1_200,
			outputTokens: 300,
			cacheReadTokens: 4_000,
			cacheWriteTokens: 500,
			costUsd: 0.08,
			turns: 2,
		});

		// Queued zero-token run should NOT appear in usage runs
		store.createRun(chief.id, "message");

		// Old finished run outside sinceMs window
		const oldRun = store.createRun(chief.id, "message");
		store.updateRun(oldRun.id, {
			state: "succeeded",
			startedAt: now - 10 * 86_400_000,
			endedAt: now - 10 * 86_400_000,
			model: "gpt-5.4",
			provider: "openai",
			inputTokens: 500,
			outputTokens: 100,
			costUsd: 0.02,
			turns: 1,
		});

		const recent = store.listUsageRuns(now - 86_400_000);
		expect(recent).toHaveLength(1);
		expect(recent[0]?.id).toBe(usedRun.id);
		expect(recent[0]?.source).toBe("local");
		expect(recent[0]?.botName).toBe(chief.name);
		expect(recent[0]?.botIsMain).toBe(true);
		expect(recent[0]?.inputTokens).toBe(1_200);
		expect(recent[0]?.cacheReadTokens).toBe(4_000);
		expect(recent[0]?.costUsd).toBeCloseTo(0.08, 6);

		const all = store.listUsageRuns();
		expect(all).toHaveLength(2);
	});

	it("listUsageRuns excludes 0-token succeeded/cancelled NOOP runs while retaining 0-token failed runs (P2-7)", () => {
		const store = createMemoryStore();
		const chief = store.ensureChiefBot("/tmp/work");
		const now = Date.now();

		const noopSucceeded = store.createRun(chief.id, "routine");
		store.updateRun(noopSucceeded.id, {
			state: "succeeded",
			startedAt: now - 5_000,
			endedAt: now - 4_000,
			inputTokens: 0,
			outputTokens: 0,
			costUsd: 0,
		});

		const noopCancelled = store.createRun(chief.id, "message");
		store.updateRun(noopCancelled.id, {
			state: "cancelled",
			startedAt: now - 4_000,
			endedAt: now - 3_500,
			inputTokens: 0,
			outputTokens: 0,
			costUsd: 0,
		});

		const failedZero = store.createRun(chief.id, "routine");
		store.updateRun(failedZero.id, {
			state: "failed",
			startedAt: now - 3_000,
			endedAt: now - 2_500,
			error: "Boot crashed",
			inputTokens: 0,
			outputTokens: 0,
			costUsd: 0,
		});

		const cancelledWithTokens = store.createRun(chief.id, "message");
		store.updateRun(cancelledWithTokens.id, {
			state: "cancelled",
			startedAt: now - 2_000,
			endedAt: now - 1_500,
			inputTokens: 250,
			outputTokens: 40,
			costUsd: 0.005,
		});

		const allIds = store.listUsageRuns().map(r => r.id);
		expect(allIds).toEqual(expect.arrayContaining([failedZero.id, cancelledWithTokens.id]));
		expect(allIds).not.toContain(noopSucceeded.id);
		expect(allIds).not.toContain(noopCancelled.id);

		const sinceIds = store.listUsageRuns(now - 60_000).map(r => r.id);
		expect(sinceIds).toEqual(expect.arrayContaining([failedZero.id, cancelledWithTokens.id]));
		expect(sinceIds).not.toContain(noopSucceeded.id);
		expect(sinceIds).not.toContain(noopCancelled.id);
	});

	it("migration.chief_prompt_v3 preserves inherit when workspace default is ask or full-auto while still upgrading explicit smart-auto (P1-9)", async () => {
		for (const wsDefault of ["ask", "full-auto"] as const) {
			const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-local-mig-v3-${wsDefault}-`));
			const dbPath = path.join(rootDir, "bots.sqlite");
			try {
				const store1 = new LocalBotStore(dbPath);
				store1.updateWorkspaceSettings({ defaultApprovalMode: wsDefault });
				const chiefInherit = store1.createBot({
					name: "Chief Inherit",
					isMain: true,
					approvalMode: "inherit",
					autonomyTrack: "standard",
				});
				const chiefSmart = store1.createBot({
					name: "Chief Smart",
					isMain: true,
					approvalMode: "smart-auto",
					autonomyTrack: "standard",
				});
				store1.setSetting("migration.chief_prompt_v2", "1");
				store1.deleteSetting("migration.chief_prompt_v3");
				store1.close();

				const store2 = new LocalBotStore(dbPath);
				try {
					expect(store2.getBot(chiefInherit.id)?.approvalMode).toBe("inherit");
					expect(store2.getBot(chiefSmart.id)?.approvalMode).toBe("executive-auto");
					expect(store2.getSetting("migration.chief_prompt_v3")).toBe("1");
				} finally {
					store2.close();
				}
			} finally {
				await fs.rm(rootDir, { recursive: true, force: true });
			}
		}
	});

	it("deleteBot cleans orphaned executive state rows across all 6 executive tables without touching other bots (P1-10)", () => {
		const store = createMemoryStore();
		const chief = store.createBot({ name: "Chief", isMain: true });
		const temp = store.createBot({ name: "TempBot" });

		store.addOpenLoop({ botId: chief.id, topic: "Chief loop" });
		store.addOpenLoop({ botId: temp.id, topic: "Temp loop" });
		store.recordThought({ botId: chief.id, thought: "Chief thought" });
		store.recordThought({ botId: temp.id, thought: "Temp thought" });
		store.createBriefing({ botId: chief.id, tier: "digest", title: "Chief brief", summary: "s", bodyMd: "b" });
		store.createBriefing({ botId: temp.id, tier: "digest", title: "Temp brief", summary: "s", bodyMd: "b" });
		store.enqueueDeferredApproval({
			botId: chief.id,
			title: "Chief def",
			actionSummary: "a",
			toolName: "bash",
			argsJson: "{}",
			riskCategory: "shell",
		});
		store.enqueueDeferredApproval({
			botId: temp.id,
			title: "Temp def",
			actionSummary: "a",
			toolName: "bash",
			argsJson: "{}",
			riskCategory: "shell",
		});
		store.createHumanRequest({ botId: chief.id, kind: "decision", title: "Chief help", reason: "r" });
		store.createHumanRequest({ botId: temp.id, kind: "decision", title: "Temp help", reason: "r" });
		store.recordEvolutionEntry({ botId: chief.id, kind: "prompt", target: "p1", hypothesis: "h1" });
		store.recordEvolutionEntry({ botId: temp.id, kind: "prompt", target: "p2", hypothesis: "h2" });

		store.deleteBot(temp.id);

		expect(store.listOpenLoops({ botId: temp.id })).toHaveLength(0);
		expect(store.listThoughts({ botId: temp.id })).toHaveLength(0);
		expect(store.listBriefings({ botId: temp.id })).toHaveLength(0);
		expect(store.listDeferredApprovals({ botId: temp.id })).toHaveLength(0);
		expect(store.listHumanRequests({ botId: temp.id })).toHaveLength(0);
		expect(store.listEvolutionEntries({ botId: temp.id })).toHaveLength(0);

		expect(store.listOpenLoops({ botId: chief.id })).toHaveLength(1);
		expect(store.listThoughts({ botId: chief.id })).toHaveLength(1);
		expect(store.listBriefings({ botId: chief.id })).toHaveLength(1);
		expect(store.listDeferredApprovals({ botId: chief.id })).toHaveLength(1);
		expect(store.listHumanRequests({ botId: chief.id })).toHaveLength(1);
		expect(store.listEvolutionEntries({ botId: chief.id })).toHaveLength(1);
	});

	it("clamps sleepDreamIntervalHours up to 168h and supports listSettingsByPrefix (P2-13 / P1-10)", () => {
		const store = createMemoryStore();
		expect(store.updateExecutiveSettings({ sleepDreamIntervalHours: 120 }).sleepDreamIntervalHours).toBe(120);
		expect(store.getExecutiveSettings().sleepDreamIntervalHours).toBe(120);
		expect(store.updateExecutiveSettings({ sleepDreamIntervalHours: 500 }).sleepDreamIntervalHours).toBe(168);
		expect(store.getExecutiveSettings().sleepDreamIntervalHours).toBe(168);

		store.setSetting("speculative_worktree:bot/a", '{"branch":"bot/a"}');
		store.setSetting("speculative_worktree:bot/b", '{"branch":"bot/b"}');
		store.setSetting("other:key", "x");
		expect(store.listSettingsByPrefix("speculative_worktree:").map(r => r.key)).toEqual([
			"speculative_worktree:bot/a",
			"speculative_worktree:bot/b",
		]);
	});

	it("P0-13: encrypts channel secrets & companion bridge bearer token at rest in SQLite and migrates legacy plaintext rows", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-secret-env-"));
		const dbPathGcm = path.join(rootDir, "gcm-bots.db");
		const dbPathSafe = path.join(rootDir, "safe-bots.db");
		const tgToken = "123456789:AAH_SUPER_SECRET_BOT_TOKEN_XYZ";
		const webhookSecret = "whsec_feishu_signing_998877";
		const companionToken = "omp_companion_bearer_secret_445566";

		const readRawSetting = (dbPath: string, key: string): string | null => {
			const rawDb = new DatabaseSync(dbPath);
			try {
				const row = rawDb.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
					| { value?: string }
					| undefined;
				return typeof row?.value === "string" ? row.value : null;
			} finally {
				rawDb.close();
			}
		};

		try {
			// 1. Default AES-256-GCM key-file envelope (when safeStorage is omitted)
			const store1 = new LocalBotStore(dbPathGcm);
			store1.updateExecutiveSettings({
				messagingChannels: [
					{
						id: "tg-main",
						kind: "telegram",
						name: "Telegram",
						enabled: true,
						chatId: "10001",
						botToken: tgToken,
					} as never,
					{
						id: "feishu-ops",
						kind: "feishu",
						name: "Feishu",
						enabled: true,
						webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/demo",
						signingSecret: webhookSecret,
					} as never,
				],
			});
			store1.setCompanionBridgeConfig({ remoteUrl: "https://remote.example.com", token: companionToken });
			store1.close();

			// Verify ZERO plaintext secrets on disk in raw SQLite `settings` table
			const rawTgGcm = readRawSetting(dbPathGcm, "executive_channel_secret:tg-main")!;
			const rawFeishuGcm = readRawSetting(dbPathGcm, "executive_channel_secret:feishu-ops")!;
			const rawBridgeGcm = readRawSetting(dbPathGcm, "companion_bridge_config")!;
			expect(rawTgGcm.startsWith("enc:gcm:v1:")).toBe(true);
			expect(rawTgGcm).not.toContain(tgToken);
			expect(rawFeishuGcm.startsWith("enc:gcm:v1:")).toBe(true);
			expect(rawFeishuGcm).not.toContain(webhookSecret);
			expect(rawBridgeGcm.startsWith("enc:gcm:v1:")).toBe(true);
			expect(rawBridgeGcm).not.toContain(companionToken);

			// Re-open store and verify transparent decryption + legacy plaintext migration
			const rawDb = new DatabaseSync(dbPathGcm);
			try {
				rawDb
					.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
					.run("executive_channel_secret:tg-legacy", JSON.stringify({ botToken: "legacy_tg_token_001" }));
				rawDb
					.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)")
					.run(
						"companion_bridge_config",
						JSON.stringify({ remoteUrl: "https://legacy.example.com", token: "legacy_bridge_tok_002" }),
					);
			} finally {
				rawDb.close();
			}

			const store2 = new LocalBotStore(dbPathGcm);
			try {
				expect(store2.getChannelSecret("tg-main")?.botToken).toBe(tgToken);
				expect(store2.getChannelSecret("feishu-ops")?.signingSecret).toBe(webhookSecret);
				// Legacy plaintext rows decrypt transparently and immediately migrate to encrypted on disk
				expect(store2.getChannelSecret("tg-legacy")?.botToken).toBe("legacy_tg_token_001");
				expect(store2.getCompanionBridgeConfig()).toEqual({
					remoteUrl: "https://legacy.example.com",
					token: "legacy_bridge_tok_002",
				});
			} finally {
				store2.close();
			}

			const migratedLegacyChannel = readRawSetting(dbPathGcm, "executive_channel_secret:tg-legacy")!;
			const migratedLegacyBridge = readRawSetting(dbPathGcm, "companion_bridge_config")!;
			expect(migratedLegacyChannel.startsWith("enc:gcm:v1:")).toBe(true);
			expect(migratedLegacyChannel).not.toContain("legacy_tg_token_001");
			expect(migratedLegacyBridge.startsWith("enc:gcm:v1:")).toBe(true);
			expect(migratedLegacyBridge).not.toContain("legacy_bridge_tok_002");

			// 2. Electron safeStorage envelope (`enc:ss:v1:...`)
			const mockSafeStorage: SafeStorageLike = {
				isEncryptionAvailable: () => true,
				encryptString: plaintext => Buffer.from(`SS::${Buffer.from(plaintext, "utf8").toString("hex")}`, "utf8"),
				decryptString: encrypted => {
					const raw = encrypted.toString("utf8");
					if (!raw.startsWith("SS::")) throw new Error("bad cipher");
					return Buffer.from(raw.slice(4), "hex").toString("utf8");
				},
			};
			const storeSs = new LocalBotStore(dbPathSafe, { safeStorage: mockSafeStorage });
			try {
				storeSs.setChannelSecret("tg-ss", { botToken: tgToken });
				storeSs.setCompanionBridgeConfig({ remoteUrl: "https://ss.example.com", token: companionToken });
				expect(storeSs.getChannelSecret("tg-ss")?.botToken).toBe(tgToken);
				expect(storeSs.getCompanionBridgeConfig()?.token).toBe(companionToken);
			} finally {
				storeSs.close();
			}

			const rawTgSs = readRawSetting(dbPathSafe, "executive_channel_secret:tg-ss")!;
			const rawBridgeSs = readRawSetting(dbPathSafe, "companion_bridge_config")!;
			expect(rawTgSs.startsWith("enc:ss:v1:")).toBe(true);
			expect(rawTgSs).not.toContain(tgToken);
			expect(rawBridgeSs.startsWith("enc:ss:v1:")).toBe(true);
			expect(rawBridgeSs).not.toContain(companionToken);
		} finally {
			await fs.rm(rootDir, { recursive: true, force: true });
		}
	});

	it("P1-4 / P1-7 / P2-10: LocalSecretEnvelope never overwrites existing/corrupt keys, preserves unreadable channel secrets on settings update, and guards closed store settings", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-secret-harden-"));
		const dbPath = path.join(rootDir, "bots.db");
		const keyPath = path.join(rootDir, ".omp-store.key");
		try {
			// 1. decrypt() on missing key file must NOT create or touch the key file on disk.
			const envMissing = new LocalSecretEnvelope(dbPath);
			const fakeCipher = "enc:gcm:v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AAAA";
			expect(envMissing.decrypt(fakeCipher)).toBeNull();
			expect(envMissing.hasUnreadableCiphertext(fakeCipher)).toBe(true);
			expect(envMissing.tryDecrypt(fakeCipher)).toEqual({ ok: false, unreadable: true });
			await expect(fs.stat(keyPath)).rejects.toThrow();

			// 2. Atomic key creation preserves an existing raw 32-byte key and NEVER overwrites a corrupt key file.
			const rawKeyBytes = Buffer.alloc(32, 0xab);
			await fs.writeFile(keyPath, rawKeyBytes, { mode: 0o600 });
			const envRaw = new LocalSecretEnvelope(dbPath);
			const ctFromRaw = envRaw.encrypt("hello-raw-key");
			expect(envRaw.decrypt(ctFromRaw)).toBe("hello-raw-key");
			expect(Buffer.from(await fs.readFile(keyPath))).toEqual(rawKeyBytes);

			const corruptDbPath = path.join(rootDir, "corrupt", "bots.db");
			const corruptKeyPath = path.join(rootDir, "corrupt", ".omp-store.key");
			await fs.mkdir(path.dirname(corruptKeyPath), { recursive: true });
			await fs.writeFile(corruptKeyPath, "NOT_A_VALID_KEY_FILE", { mode: 0o600 });
			const envCorrupt = new LocalSecretEnvelope(corruptDbPath);
			expect(() => envCorrupt.encrypt("secret")).toThrow(/corrupt/i);
			expect(await fs.readFile(corruptKeyPath, "utf8")).toBe("NOT_A_VALID_KEY_FILE");

			// 3. Unreadable ciphertext in SQLite is NOT wiped by updateExecutiveSettings when no replacement secret is given.
			const storeKeyPath = path.join(rootDir, ".local-bot-store.key");
			await fs.rm(storeKeyPath, { force: true });
			const store1 = new LocalBotStore(dbPath);
			store1.updateExecutiveSettings({
				messagingChannels: [
					{
						id: "tg-1",
						kind: "telegram",
						name: "Telegram Primary",
						enabled: true,
						chatId: "10001",
						botToken: "111:ORIGINAL_TOKEN",
					} as never,
					{
						id: "wh-1",
						kind: "webhook",
						name: "Ops Hook",
						enabled: true,
						webhookUrl: "https://hooks.example.com/ops",
						signingSecret: "whsec_original",
					} as never,
				],
			});
			store1.close();

			const readRaw = (key: string): string | null => {
				const rawDb = new DatabaseSync(dbPath);
				try {
					const row = rawDb.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
						| { value?: string }
						| undefined;
					return typeof row?.value === "string" ? row.value : null;
				} finally {
					rawDb.close();
				}
			};
			const originalTgCipher = readRaw("executive_channel_secret:tg-1")!;
			const originalWhCipher = readRaw("executive_channel_secret:wh-1")!;
			expect(originalTgCipher.startsWith("enc:gcm:v1:")).toBe(true);

			// Swap out key file with a different key so existing ciphertexts become unreadable.
			const savedOriginalKey = await fs.readFile(storeKeyPath);
			await fs.writeFile(storeKeyPath, `${Buffer.alloc(32, 0xcd).toString("base64")}\n`, { mode: 0o600 });

			const store2 = new LocalBotStore(dbPath);
			try {
				expect(store2.getChannelSecret("tg-1")).toBeNull();
				// Updating channel metadata/headers/quietHours without replacement primary secret MUST preserve unreadable blobs!
				const updated = store2.updateExecutiveSettings({
					quietHours: { enabled: true, startHour: 22, endHour: 7, timezone: "UTC" },
					messagingChannels: [
						{
							id: "tg-1",
							kind: "telegram",
							name: "Telegram Renamed",
							enabled: false,
							chatId: "10001",
						} as never,
						{
							id: "wh-1",
							kind: "webhook",
							name: "Ops Hook Renamed",
							enabled: true,
							webhookUrl: "https://hooks.example.com/ops",
							headers: { "X-Extra": "1" },
						} as never,
					],
				});
				expect(updated.messagingChannels.find(c => c.id === "tg-1")?.botTokenConfigured).toBe(true);
				expect(updated.messagingChannels.find(c => c.id === "wh-1")?.botTokenConfigured).toBe(true);
				expect(readRaw("executive_channel_secret:tg-1")).toBe(originalTgCipher);
				expect(readRaw("executive_channel_secret:wh-1")).toBe(originalWhCipher);
			} finally {
				store2.close();
			}

			// Restore original key -> original secrets still decrypt cleanly!
			await fs.writeFile(storeKeyPath, savedOriginalKey, { mode: 0o600 });
			const store3 = new LocalBotStore(dbPath);
			expect(store3.getChannelSecret("tg-1")?.botToken).toBe("111:ORIGINAL_TOKEN");
			expect(store3.getChannelSecret("wh-1")?.signingSecret).toBe("whsec_original");

			// 4. Closed store getSetting/setSetting/setChannelManagerState do not throw on async teardown races.
			store3.close();
			expect(store3.getSetting("executive_settings")).toBeNull();
			expect(() => store3.setSetting("executive_channel_state", "{}")).not.toThrow();
			expect(() =>
				store3.setChannelManagerState({ telegramOffsets: {}, queuedBriefings: [], queuedApprovals: [] }),
			).not.toThrow();
		} finally {
			await fs.rm(rootDir, { recursive: true, force: true });
		}
	});

	it("P1-52: unifies group ownerBotId/adminBotId, honors everyone mode with null admin, and reconciles on bot deletion", () => {
		const store = createMemoryStore();
		const chief = store.ensureChiefBot("/tmp/work");
		const alice = store.createBot({ name: "Alice", role: "Researcher" });
		const bob = store.createBot({ name: "Bob", role: "Reviewer" });

		// mode="everyone" with explicit adminBotId: null MUST leave both adminBotId and ownerBotId null (not Chief).
		const everyoneGroup = store.createGroup({
			name: "Open Floor",
			mode: "everyone",
			adminBotId: null,
			memberIds: [chief.id, alice.id, bob.id],
		});
		expect(everyoneGroup.adminBotId).toBeNull();
		expect(everyoneGroup.ownerBotId).toBeNull();

		// mode="admin" with adminBotId=alice sets both adminBotId and ownerBotId to alice.
		const adminGroup = store.createGroup({
			name: "Core Council",
			mode: "admin",
			adminBotId: alice.id,
			memberIds: [chief.id, alice.id, bob.id],
		});
		expect(adminGroup.adminBotId).toBe(alice.id);
		expect(adminGroup.ownerBotId).toBe(alice.id);

		// Explicitly changing adminBotId in updateGroup syncs ownerBotId when ownerBotId is omitted.
		const reassigned = store.updateGroup(adminGroup.id, { adminBotId: bob.id });
		expect(reassigned?.adminBotId).toBe(bob.id);
		expect(reassigned?.ownerBotId).toBe(bob.id);

		// Switching to mode="everyone" with adminBotId=null clears both.
		const switchedEveryone = store.updateGroup(everyoneGroup.id, { adminBotId: alice.id });
		expect(switchedEveryone?.adminBotId).toBe(alice.id);
		expect(switchedEveryone?.ownerBotId).toBe(alice.id);
		// Deleting alice on mode="everyone" reconciles admin/owner to null; deleting bob on mode="admin" transfers to remaining member.
		store.deleteBot(alice.id);
		const afterAliceDel = store.getGroup(everyoneGroup.id);
		expect(afterAliceDel?.adminBotId).toBeNull();
		expect(afterAliceDel?.ownerBotId).toBeNull();

		store.deleteBot(bob.id);
		const afterBobDel = store.getGroup(adminGroup.id);
		expect(afterBobDel?.adminBotId).toBe(chief.id);
		expect(afterBobDel?.ownerBotId).toBe(chief.id);
	});

	it("P1-53 & P1-54: excludes mid-session/synced war-room messages from unread counts and fairly caps listGroupMessages per group", () => {
		const store = createMemoryStore();
		const chief = store.ensureChiefBot("/tmp/work");
		const worker = store.createBot({ name: "Worker", role: "Helper" });
		const g1 = store.createGroup({ name: "Group A", memberIds: [chief.id, worker.id] });
		const g2 = store.createGroup({ name: "Group B", memberIds: [chief.id, worker.id] });
		const g3 = store.createGroup({ name: "Group C", memberIds: [chief.id, worker.id] });

		const chatRun = store.createRun(worker.id, "message", null, g1.id);

		// P1-53: mid-session message & syncWithOrigin=true synthesis are excluded from group unreadCount (no-cursor & with-cursor).
		const syncedSession = store.createGroupSession({
			groupId: g1.id,
			groupName: g1.name,
			topic: "DM Synced Roundtable",
			maxRounds: 2,
			participantIds: [worker.id],
			syncWithOrigin: true,
		});
		store.addGroupMessage(g1.id, "bot", worker.id, "Round 1 chatter", [], "visible", chatRun.id, undefined, {
			sessionId: syncedSession.id,
			round: 1,
			stance: "input",
		});
		store.addGroupMessage(g1.id, "bot", chief.id, "Synced synthesis", [], "visible", chatRun.id, undefined, {
			sessionId: syncedSession.id,
			round: 2,
			stance: "synthesis",
		});
		expect(store.listTargetSummaries()[`group:${g1.id}`]?.unreadCount ?? 0).toBe(0);

		// Unsynced synthesis + normal visible group message ARE counted in unreadCount.
		const unsyncedSession = store.createGroupSession({
			groupId: g1.id,
			groupName: g1.name,
			topic: "Native Group Roundtable",
			maxRounds: 1,
			participantIds: [worker.id],
			syncWithOrigin: false,
		});
		store.addGroupMessage(g1.id, "bot", worker.id, "Mid-session hidden", [], "visible", chatRun.id, undefined, {
			sessionId: unsyncedSession.id,
			round: 1,
			stance: "input",
		});
		store.addGroupMessage(g1.id, "bot", chief.id, "Visible synthesis", [], "visible", chatRun.id, undefined, {
			sessionId: unsyncedSession.id,
			round: 1,
			stance: "synthesis",
		});
		store.addGroupMessage(g1.id, "bot", worker.id, "Direct group update", [], "visible", chatRun.id);
		expect(store.listTargetSummaries()[`group:${g1.id}`]?.unreadCount).toBe(2);
		// Also verify with explicit read cursor earlier than messages (groupUnreadWithCursorStmt).
		store.markTargetRead(`group:${g1.id}`, Date.now() - 60_000);
		expect(store.listTargetSummaries()[`group:${g1.id}`]?.unreadCount).toBe(2);

		// P1-54: Fair per-group cap via Math.floor without cross-group slice evicting older groups.
		for (let i = 0; i < 6; i += 1) {
			store.addGroupMessage(g1.id, "bot", worker.id, `g1-msg-${i}`);
		}
		for (let i = 0; i < 6; i += 1) {
			store.addGroupMessage(g2.id, "bot", worker.id, `g2-msg-${i}`);
		}
		for (let i = 0; i < 6; i += 1) {
			store.addGroupMessage(g3.id, "bot", worker.id, `g3-msg-${i}`);
		}
		const fairAll = store.listGroupMessages(undefined, 9);
		const byGroup = new Map<string, number>();
		for (const msg of fairAll) {
			byGroup.set(msg.groupId, (byGroup.get(msg.groupId) ?? 0) + 1);
		}
		expect(byGroup.get(g1.id)).toBe(3);
		expect(byGroup.get(g2.id)).toBe(3);
		expect(byGroup.get(g3.id)).toBe(3);
	});

	it("P1-63, P1-72 & P2-28: excludes heartbeat track from daily routine counts, validates IANA timezone, and normalizes Telegram allowedChatIds", () => {
		const store = createMemoryStore();
		const chief = store.ensureChiefBot("/tmp/work");
		const now = Date.now();

		// P1-63: heartbeat track routines & synthetic track:heartbeat are excluded from daily caps.
		const hbRoutine = store.createRoutine(
			{
				botId: chief.id,
				name: "Heartbeat Patrol",
				prompt: "patrol",
				schedule: { kind: "interval", everyMs: 60_000, anchor: now },
				mode: "heartbeat",
				suppressNoop: true,
				track: "heartbeat",
			},
			now + 60_000,
		);
		const normalRoutine = store.createRoutine(
			{
				botId: chief.id,
				name: "Morning Report",
				prompt: "report",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: now },
				mode: "full",
				suppressNoop: false,
				track: "custom",
			},
			now + 3_600_000,
		);
		store.recordRoutineOutcome(hbRoutine.id, chief.id, now - 30_000, "succeeded", null, now - 20_000);
		store.recordRoutineOutcome("track:heartbeat", chief.id, now - 25_000, "succeeded", null, now - 15_000);
		store.recordRoutineOutcome(normalRoutine.id, chief.id, now - 10_000, "succeeded", null, now - 5_000);

		const dailyCounts = store.getDailyRoutineCountsByBot(now - 60_000);
		expect(dailyCounts[chief.id]).toBe(1);
		expect(store.countBotRoutineRunsSince(chief.id, now - 60_000, { excludeHeartbeatTrack: true })).toBe(1);
		expect(store.countBotRoutineRunsSince(chief.id, now - 60_000, { excludeHeartbeatTrack: false })).toBe(3);

		// P1-72: reject invalid IANA quietHours.timezone, accept valid one.
		expect(() =>
			store.updateExecutiveSettings({
				quietHours: { enabled: true, startHour: 23, endHour: 7, timezone: "Mars/Olympus" },
			}),
		).toThrow(/Invalid IANA timezone/i);

		const validExec = store.updateExecutiveSettings({
			quietHours: { enabled: true, startHour: 23, endHour: 7, timezone: "Asia/Shanghai" },
			messagingChannels: [
				{
					id: "tg-norm",
					kind: "telegram",
					name: "TG Multi",
					enabled: true,
					allowedChatIds: ["10001", " 10002 ", "10001"],
					botToken: "999:NORM_TOKEN",
				} as never,
			],
		});
		expect(validExec.quietHours.timezone).toBe("Asia/Shanghai");
		// P2-28: allowedChatIds normalized into comma-separated deduplicated chatId.
		expect(validExec.messagingChannels.find(c => c.id === "tg-norm")?.chatId).toBe("10001,10002");

		// P1-72: syncChiefExecutiveRoutines safely falls back if persisted timezone was corrupted externally.
		store.setSetting(
			"executive_settings",
			JSON.stringify({
				...validExec,
				quietHours: { enabled: true, startHour: 23, endHour: 7, timezone: "Invalid/Zone_Corrupt" },
			}),
		);
		expect(() => store.syncChiefExecutiveRoutines(chief.id)).not.toThrow();
	});

	it("P1-22, P1-70 & P2-18: closes linked waits on routine/group delete, returns expired rows with excludeIds, and returns threadId in searchMessages", () => {
		const store = createMemoryStore();
		const chief = store.ensureChiefBot("/tmp/work");
		const group = store.createGroup({ name: "Wait Room", memberIds: [chief.id] });
		const now = Date.now();

		const routine = store.createRoutine(
			{
				botId: chief.id,
				name: "Poll Job",
				prompt: "poll",
				schedule: { kind: "interval", everyMs: 60_000, anchor: now },
			},
			now + 60_000,
		);
		const routineWait = store.createAgentWait({
			botId: chief.id,
			requestSummary: "Waiting on Poll Job",
			note: "check result",
			wakeSource: "routine",
			routineId: routine.id,
		});
		const groupWait = store.createAgentWait({
			botId: chief.id,
			groupId: group.id,
			requestSummary: "Waiting in group",
			note: "group continuation",
			wakeSource: "check_back",
		});

		// P1-22: deleteRoutine closes linked open waits and returns them.
		const closedRoutineWaits = store.deleteRoutine(routine.id);
		expect(closedRoutineWaits.map(w => w.id)).toEqual([routineWait.id]);
		expect(store.getAgentWait(routineWait.id)?.status).toBe("closed");

		// P1-22: deleteGroup closes group open waits (never leaking them into DM with groupId=null).
		const closedGroupWaits = store.deleteGroup(group.id);
		expect(closedGroupWaits.map(w => w.id)).toEqual([groupWait.id]);
		expect(store.getAgentWait(groupWait.id)?.status).toBe("closed");

		// P1-70: expireStaleDeferredApprovals & expireStaleHumanRequests return expired rows & honor excludeIds.
		const oldTs = now - 10 * 60_000;
		const def1 = store.enqueueDeferredApproval(
			{
				botId: chief.id,
				title: "Run old action 1",
				actionSummary: "old action 1",
				toolName: "bash",
				argsJson: "{}",
				riskCategory: "shell",
			},
			oldTs,
		);
		const def2 = store.enqueueDeferredApproval(
			{
				botId: chief.id,
				title: "Run old action 2",
				actionSummary: "old action 2",
				toolName: "bash",
				argsJson: "{}",
				riskCategory: "shell",
			},
			oldTs,
		);
		const expiredDefs = store.expireStaleDeferredApprovals(60_000, now, new Set([def2.id]));
		expect(expiredDefs.map(d => d.id)).toEqual([def1.id]);
		expect(expiredDefs[0]?.status).toBe("expired");
		expect(store.getDeferredApproval(def2.id)?.status).toBe("pending");

		const reconciled = store.reconcileExpiredDeferredApproval(def1.id, "approved", "resolved after lock", now + 10);
		expect(reconciled?.status).toBe("approved");
		expect(reconciled?.resolutionNote).toBe("resolved after lock");

		const hr1 = store.createHumanRequest(
			{ botId: chief.id, kind: "secret", title: "Q1", reason: "need input", secretKeyName: "TEST_KEY_ONE" },
			oldTs,
		);
		const hr2 = store.createHumanRequest(
			{ botId: chief.id, kind: "secret", title: "Q2", reason: "locked", secretKeyName: "TEST_KEY_TWO" },
			oldTs,
		);
		const expiredHrs = store.expireStaleHumanRequests(60_000, now, new Set([hr2.id]));
		expect(expiredHrs.map(h => h.id)).toEqual([hr1.id]);
		expect(expiredHrs[0]?.status).toBe("expired");
		expect(store.getHumanRequest(hr2.id)?.status).toBe("pending");

		// P2-18: searchMessages returns threadId on branch messages and omits it on main DM messages.
		const anchorMsg = store.addMessage(chief.id, "user", "AnchorForBranch771");
		const { thread } = store.createBranchThread(chief.id, anchorMsg.id, "Side Branch");
		store.addMessage(chief.id, "user", "UniqueSearchTokenMain771");
		store.addMessage(chief.id, "assistant", "UniqueSearchTokenBranch882", null, { threadId: thread.id });

		const branchHits = store.searchMessages("UniqueSearchTokenBranch882");
		expect(branchHits).toHaveLength(1);
		expect(branchHits[0]?.threadId).toBe(thread.id);

		const mainHits = store.searchMessages("UniqueSearchTokenMain771");
		expect(mainHits).toHaveLength(1);
		expect(mainHits[0]?.threadId).toBeUndefined();
	});

	it("W2-05, W2-07 & W2-18: creates hot indexes, prunes mcp_idempotency/closed agent_waits/executive rows, and cleans bot_thinking_level & feedback on deleteBot", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-store-w2-"));
		const dbPath = path.join(rootDir, "bots.db");
		try {
			const store = new LocalBotStore(dbPath);
			const chief = store.ensureChiefBot(path.join(rootDir, "work"));
			const worker = store.createBot({ name: "TempWorker", role: "Helper" });
			const now = Date.now();
			const oldTs = now - 45 * 24 * 60 * 60_000;

			// W2-18: set per-bot thinking level + briefing feedback, then deleteBot.
			store.setSetting(`bot_thinking_level:${worker.id}`, "high");
			const briefing = store.createBriefing(
				{ botId: worker.id, tier: "digest", title: "Old Worker Digest", summary: "s", bodyMd: "b" },
				now,
			);
			store.recordFeedback({ briefingId: briefing.id, topicTags: ["ops"], signal: "thumbs_up" }, now);
			store.deleteBot(worker.id);
			expect(store.getSetting(`bot_thinking_level:${worker.id}`)).toBeNull();

			// Seed old pruneable data + recent/active data for W2-07.
			const closedWait = store.createAgentWait({
				botId: chief.id,
				requestSummary: "Old closed wait",
				note: "done",
				wakeSource: "webhook",
			});
			store.closeAgentWait(closedWait.id, "closed");
			const openWait = store.createAgentWait({
				botId: chief.id,
				requestSummary: "Active open wait",
				note: "still waiting",
				wakeSource: "webhook",
			});
			const oldBriefing = store.createBriefing(
				{ botId: chief.id, tier: "digest", title: "Stale Digest", summary: "old", bodyMd: "old" },
				oldTs,
			);
			store.rateBriefing(oldBriefing.id, -1, oldTs);
			store.close();

			// Verify W2-05 hot indexes, W2-18 feedback cleanup, and backdate timestamps for W2-07 pruning.
			const rawDb = new DatabaseSync(dbPath);
			try {
				const idxRows = rawDb.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{
					name: string;
				}>;
				const idxNames = new Set(idxRows.map(r => r.name));
				expect(idxNames.has("local_tool_steps_run_idx")).toBe(true);
				expect(idxNames.has("local_runs_state_created_idx")).toBe(true);
				expect(idxNames.has("local_audit_bot_created_idx")).toBe(true);
				expect(idxNames.has("local_delegations_work_ref_idx")).toBe(true);

				const fbCount = rawDb
					.prepare("SELECT COUNT(*) AS cnt FROM bot_feedback_events WHERE briefing_id = ?")
					.get(briefing.id) as { cnt: number };
				expect(fbCount.cnt).toBe(0);

				rawDb
					.prepare("UPDATE agent_waits SET created_at = ?, updated_at = ? WHERE id = ?")
					.run(oldTs, oldTs, closedWait.id);
				rawDb
					.prepare("UPDATE agent_waits SET created_at = ?, updated_at = ? WHERE id = ?")
					.run(oldTs, oldTs, openWait.id);
				rawDb
					.prepare(
						"INSERT INTO mcp_idempotency(grant_id, tool_name, request_id, args_hash, status, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
					)
					.run("grant-1", "ask_bot", "req-done", "h1", "completed", "{}", oldTs);
				rawDb
					.prepare(
						"INSERT INTO mcp_idempotency(grant_id, tool_name, request_id, args_hash, status, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
					)
					.run("grant-1", "ask_bot", "req-flight", "h2", "in_flight", null, oldTs);
			} finally {
				rawDb.close();
			}

			const store2 = new LocalBotStore(dbPath);
			try {
				const pruned = store2.pruneOldData(30, now);
				expect(pruned.mcpIdempotency).toBe(1);
				expect(pruned.agentWaits).toBe(1);
				expect(pruned.executive).toBeGreaterThanOrEqual(1);
				expect(store2.getAgentWait(closedWait.id)).toBeNull();
				expect(store2.getAgentWait(openWait.id)).not.toBeNull();
			} finally {
				store2.close();
			}
		} finally {
			await fs.rm(rootDir, { recursive: true, force: true });
		}
	});

	it("W2-06 & F-12: listTargetSummaries derives previews without parsing base64 previewUrl blobs across multiple bots/groups and extendAgentWait extends active waits safely", () => {
		const store = createMemoryStore();
		const chief = store.ensureChiefBot("/tmp/work");
		const worker = store.createBot({ name: "WorkerA", role: "Helper" });
		const group = store.createGroup({ name: "Summary Group", memberIds: [chief.id, worker.id] });

		const runChief = store.createRun(chief.id, "message");
		const runWorker = store.createRun(worker.id, "message");
		const runGroup = store.createRun(worker.id, "message", null, group.id);

		// Message with huge inline base64 previewUrl and empty content -> preview must derive "[diagram.png +1]" in SQL without pulling previewUrl.
		const hugeBase64 = `data:image/png;base64,${"A".repeat(250_000)}`;
		store.addMessage(chief.id, "assistant", "", runChief.id, {
			attachments: [
				{
					id: "a1",
					kind: "image",
					name: "diagram.png",
					mimeType: "image/png",
					size: 250_000,
					previewUrl: hugeBase64,
				},
				{ id: "a2", kind: "file", name: "notes.txt", mimeType: "text/plain", size: 42 },
			],
		});
		// Message with viewCard + unread count on worker.
		store.addMessage(worker.id, "assistant", "", runWorker.id, {
			viewCard: { id: "vc-1", kind: "confirm", title: "Approve Deploy", data: { body: "Deploy v2?" } },
		});
		// Group message with huge content (>4096 chars) & attachment.
		store.addGroupMessage(
			group.id,
			"bot",
			worker.id,
			`${" ".repeat(100)}Quarterly report summary ready ${"x".repeat(6000)}`,
			[],
			"visible",
			runGroup.id,
		);

		const summaries = store.listTargetSummaries();
		expect(summaries[`bot:${chief.id}`]?.lastPreview).toBe("[diagram.png +1]");
		expect(summaries[`bot:${chief.id}`]?.unreadCount).toBe(1);
		expect(summaries[`bot:${worker.id}`]?.lastPreview).toBe("Approve Deploy");
		expect(summaries[`bot:${worker.id}`]?.unreadCount).toBe(1);
		expect(summaries[`group:${group.id}`]?.lastPreview).toContain("Quarterly report summary ready");
		expect(summaries[`group:${group.id}`]?.unreadCount).toBe(1);

		// Mark read clears unreadCount for chief while keeping worker & group unread intact.
		store.markTargetRead(`bot:${chief.id}`, Date.now() + 10);
		const afterRead = store.listTargetSummaries();
		expect(afterRead[`bot:${chief.id}`]?.unreadCount).toBe(0);
		expect(afterRead[`bot:${worker.id}`]?.unreadCount).toBe(1);
		expect(afterRead[`group:${group.id}`]?.unreadCount).toBe(1);

		// F-12: extendAgentWait extends open/woken waits, rejects non-positive hours, and refuses closed waits.
		const now = Date.now();
		const wait = store.createAgentWait({
			botId: chief.id,
			requestSummary: "Wait for CI",
			note: "Resume after build",
			wakeSource: "webhook",
			expiresAt: now + 3_600_000,
		});
		expect(() => store.extendAgentWait(wait.id, 0, now)).toThrow(/positive/i);
		expect(() => store.extendAgentWait(wait.id, -2, now)).toThrow(/positive/i);
		const extended = store.extendAgentWait(wait.id, 24, now);
		expect(extended?.expiresAt).toBe(now + 25 * 3_600_000);
		store.closeAgentWait(wait.id, "closed");
		expect(store.extendAgentWait(wait.id, 12, now)).toBeNull();
	});

	it("Wave 3 (F-10, F-13, F-19, F-20, F-26, F-32): thinkingLevel persistence, paused group session active/recovery, MCP grant update & call logs, deleteMessage/clearGroupMessages, workspace spend caps, and markAllBriefingsRead", () => {
		const store = createMemoryStore();
		const chief = store.ensureChiefBot("/tmp/work");

		// F-10: thinkingLevel persists on createBot & updateBot and clears on null.
		const analyst = store.createBot({
			name: "Analyst",
			instructions: "Analyze data",
			thinkingLevel: "high",
		});
		expect(store.getBot(analyst.id)?.thinkingLevel).toBe("high");
		const updatedAnalyst = store.updateBot(analyst.id, { thinkingLevel: "low" });
		expect(updatedAnalyst?.thinkingLevel).toBe("low");
		expect(store.getBot(analyst.id)?.thinkingLevel).toBe("low");
		const clearedAnalyst = store.updateBot(analyst.id, { thinkingLevel: null });
		expect(clearedAnalyst?.thinkingLevel).toBeUndefined();
		expect(store.getBot(analyst.id)?.thinkingLevel).toBeUndefined();

		// F-13: paused group sessions remain active and recover cleanly on restart.
		const group = store.createGroup({ name: "War Room", memberIds: [chief.id, analyst.id] });
		const session = store.createGroupSession({
			groupId: group.id,
			groupName: group.name,
			initiatedByBotId: chief.id,
			originRunId: null,
			topic: "Launch plan",
			status: "running",
			currentRound: 1,
			maxRounds: 2,
			participantIds: [chief.id, analyst.id],
			activeSpeakerIds: [],
			passedByRound: {},
			conclusionSummary: null,
			humanIntervened: false,
			syncWithOrigin: false,
		});
		store.updateGroupSession(session.id, { status: "paused" });
		expect(store.getActiveGroupSession(group.id)?.status).toBe("paused");
		store.failStaleToolStepsAndDelegations(Date.now());
		expect(store.getGroupSession(session.id)?.status).toBe("interrupted");
		expect(store.getActiveGroupSession(group.id)).toBeNull();

		// F-19: updateMcpGrant, recordMcpGrantCallLog, listMcpGrantLogs, and live stats.
		const createdGrant = store.createMcpGrant({
			name: "CI Client",
			allowedActions: ["read_status"],
			allowedBotIds: [chief.id],
			rateLimitPerHour: 10,
			maxConcurrent: 1,
			dailyBudgetUsd: 2.0,
		});
		const editedGrant = store.updateMcpGrant(createdGrant.grant.id, {
			name: "CI Client v2",
			allowedActions: ["read_status", "chat"],
			allowedBotIds: [chief.id, analyst.id],
			rateLimitPerHour: 60,
			maxConcurrent: 3,
			dailyBudgetUsd: 5.5,
		});
		expect(editedGrant?.name).toBe("CI Client v2");
		expect(editedGrant?.allowedBotIds).toEqual([chief.id, analyst.id]);
		expect(editedGrant?.rateLimitPerHour).toBe(60);
		expect(editedGrant?.maxConcurrent).toBe(3);
		expect(editedGrant?.dailyBudgetUsd).toBe(5.5);
		// RT3-08: empty allowedBotIds MUST throw rather than escalating to wildcard ["*"].
		expect(() => store.updateMcpGrant(createdGrant.grant.id, { allowedBotIds: [] })).toThrow(
			/At least one allowed bot ID/i,
		);
		expect(() => store.updateMcpGrant(createdGrant.grant.id, { allowedBotIds: ["   ", ""] })).toThrow(
			/At least one allowed bot ID/i,
		);
		expect(store.getGrantById(createdGrant.grant.id)?.allowedBotIds).toEqual([chief.id, analyst.id]);

		store.recordMcpGrantCallLog({
			grantId: createdGrant.grant.id,
			botId: chief.id,
			action: "list_bots",
			toolName: "list_bots",
			ok: true,
			durationMs: 12,
		});
		store.recordMcpGrantCallLog({
			grantId: createdGrant.grant.id,
			botId: analyst.id,
			action: "ask_bot",
			toolName: "ask_bot",
			ok: false,
			durationMs: 45,
			error: "budget exceeded",
		});
		const logs = store.listMcpGrantLogs(createdGrant.grant.id, 10);
		expect(logs).toHaveLength(2);
		expect(logs[0]?.toolName).toBe("ask_bot");
		expect(logs[0]?.ok).toBe(false);
		expect(logs[1]?.toolName).toBe("list_bots");

		const inFlight = new Map([[createdGrant.grant.id, 2]]);
		const grantsWithLive = store.listMcpGrants(inFlight);
		expect(grantsWithLive[0]?.callsLastHour).toBe(2);
		expect(grantsWithLive[0]?.activeInFlight).toBe(2);
		expect(store.deleteMcpGrant(createdGrant.grant.id)).toBe(true);
		expect(store.listMcpGrantLogs(createdGrant.grant.id, 10)).toEqual([]);

		// F-20: deleteMessage (thread-scoped safety) and clearGroupMessages.
		const mainMsg = store.addMessage(chief.id, "user", "Keep or delete");
		const { thread } = store.createBranchThread(chief.id, mainMsg.id, "Branch A");
		const branchMsg = store.addMessage(chief.id, "user", "Branch msg", null, { threadId: thread.id });
		// Mismatched threadId refuses deletion.
		expect(store.deleteMessage(chief.id, branchMsg.id, null).deleted).toBe(false);
		expect(store.deleteMessage(chief.id, branchMsg.id, thread.id).deleted).toBe(true);
		expect(store.listMessages(chief.id, 50, undefined, thread.id).some(m => m.id === branchMsg.id)).toBe(false);

		store.addGroupMessage(group.id, "user", null, "Group line 1");
		store.addGroupMessage(group.id, "bot", chief.id, "Group line 2");
		expect(store.clearGroupMessages(group.id)).toBe(2);
		expect(store.listGroupMessages(group.id, 50)).toEqual([]);

		// F-26: Workspace spend caps persist & aggregate across all bots (including ephemeral).
		const ws = store.updateWorkspaceSettings({
			dailySpendCapUsd: 10,
			monthlySpendCapUsd: 100,
			budgetAlertThresholds: [80, 50, 100, 50],
		});
		expect(ws.dailySpendCapUsd).toBe(10);
		expect(ws.monthlySpendCapUsd).toBe(100);
		expect(ws.budgetAlertThresholds).toEqual([50, 80, 100]);
		const ephemeral = store.createBot({ name: "Worker-1", ephemeral: true });
		const r1 = store.createRun(chief.id, "message", null);
		store.updateRun(r1.id, { state: "succeeded", costUsd: 1.25 });
		const r2 = store.createRun(ephemeral.id, "message", null);
		store.updateRun(r2.id, { state: "succeeded", costUsd: 0.75 });
		expect(store.getWorkspaceDailySpendUsd()).toBeCloseTo(2.0, 5);
		expect(store.getWorkspaceMonthlySpendUsd()).toBeCloseTo(2.0, 5);

		// F-32: markAllBriefingsRead respects botId filter and global scope.
		store.createBriefing({ botId: chief.id, tier: "digest", title: "B1", summary: "s1", bodyMd: "body 1" });
		store.createBriefing({ botId: chief.id, tier: "silent_log", title: "B2", summary: "s2", bodyMd: "body 2" });
		store.createBriefing({ botId: analyst.id, tier: "proactive", title: "B3", summary: "s3", bodyMd: "body 3" });
		const chiefMarked = store.markAllBriefingsRead(chief.id);
		expect(chiefMarked).toHaveLength(2);
		expect(store.listBriefings({ unreadOnly: true })).toHaveLength(1);
		const remainingMarked = store.markAllBriefingsRead();
		expect(remainingMarked).toHaveLength(1);
		expect(store.listBriefings({ unreadOnly: true })).toHaveLength(0);
	});

	it("Wave 4 (P4-09, P4-12/P4-13, Omnichannel WS, External Vault Providers, Memory V2): SQLite PRAGMAs/checkpoint, attachment path tracking, WS channel secret encryption, encrypted external vault provider config, and CJK/conflict memory queries", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-bot-wave4-store-"));
		const dbPath = path.join(rootDir, "bots.db");
		try {
			const store = new LocalBotStore(dbPath);
			try {
				expect(store.getDbFilePath()).toBe(path.resolve(dbPath));
				expect(store.runQuickIntegrityCheck()).toEqual({ ok: true, messages: ["ok"] });
				const ckpt = store.runWalCheckpointAndOptimize();
				expect(ckpt.busy).toBe(0);

				const chief = store.ensureChiefBot(path.join(rootDir, "work"));

				// Verify per-connection PRAGMA journal_size_limit & wal_autocheckpoint on file-backed DB.
				expect(store.getSqlitePragmaSettings()).toEqual({
					journalSizeLimit: 67108864,
					walAutocheckpoint: 1000,
				});

				// Active session files, referenced attachments, thread attachment paths, and deleteMessage attachmentPaths.
				const activeSessPath = path.join(rootDir, "sessions", chief.id, "chat-active.jsonl");
				store.setSetting(`session_file:${chief.id}:chat`, activeSessPath);
				expect(store.listActiveSessionFiles().has(path.resolve(activeSessPath))).toBe(true);

				const attMain = path.join(rootDir, "work", chief.id, "attachments", "main-doc.csv");
				const attBranch = path.join(rootDir, "work", chief.id, "attachments", "branch-chart.png");
				const mainMsg = store.addMessage(chief.id, "assistant", "Here is main", null, {
					attachments: [
						{ id: "a-main", kind: "file", name: "main-doc.csv", mimeType: "text/csv", size: 42, path: attMain },
					],
				});
				const { thread } = store.createBranchThread(chief.id, mainMsg.id, "Branch W4");
				store.addMessage(chief.id, "assistant", "Here is branch", null, {
					threadId: thread.id,
					attachments: [
						{
							id: "a-branch",
							kind: "image",
							name: "branch-chart.png",
							mimeType: "image/png",
							size: 128,
							path: attBranch,
						},
					],
				});
				const referenced = store.listReferencedAttachmentPaths();
				expect(referenced.has(path.resolve(attMain))).toBe(true);
				expect(referenced.has(path.resolve(attBranch))).toBe(true);
				expect(store.listThreadAttachmentPaths(thread.id)).toEqual([attMain, attBranch]);
				const delRes = store.deleteMessage(chief.id, mainMsg.id, null);
				expect(delRes.deleted).toBe(true);
				expect(delRes.attachmentPaths).toEqual([attMain]);

				// Omnichannel WS config: encrypts appToken/botToken/appSecret, masks them on read, preserves WS fields.
				const chUpdatedAt = Date.now();
				const updatedExec = store.updateExecutiveSettings({
					messagingChannels: [
						{
							id: "ch-slack",
							kind: "slack",
							name: "Slack Two-Way",
							enabled: true,
							mode: "socket",
							appToken: "xapp-1-secret-token",
							botToken: "xoxb-secret-token",
							allowedChannelIds: ["C123", "C456"],
							allowedUserIds: ["U999"],
							botIds: [chief.id],
							eventTypes: ["briefing", "approval"],
							minTier: "proactive",
							updatedAt: chUpdatedAt,
						},
						{
							id: "ch-discord",
							kind: "discord",
							name: "Discord Gateway",
							enabled: true,
							mode: "gateway",
							botToken: "discord-bot-secret",
							allowedChannelIds: ["111222333"],
							intents: 37377,
							updatedAt: chUpdatedAt,
						},
						{
							id: "ch-feishu",
							kind: "feishu",
							name: "Feishu WS",
							enabled: true,
							mode: "ws",
							appId: "cli_abc123",
							appSecret: "feishu-app-secret",
							domain: "lark",
							allowedUserIds: ["ou_123"],
							updatedAt: chUpdatedAt,
						},
					],
				});
				const slackSaved = updatedExec.messagingChannels.find(c => c.id === "ch-slack");
				expect(slackSaved?.mode).toBe("socket");
				expect(slackSaved?.appToken).toBeUndefined();
				expect(slackSaved?.botToken).toBeUndefined();
				expect(slackSaved?.appTokenConfigured).toBe(true);
				expect(slackSaved?.botTokenConfigured).toBe(true);
				expect(slackSaved?.allowedChannelIds).toEqual(["C123", "C456"]);
				expect(slackSaved?.allowedUserIds).toEqual(["U999"]);
				expect(slackSaved?.botIds).toEqual([chief.id]);
				expect(slackSaved?.eventTypes).toEqual(["briefing", "approval"]);
				expect(slackSaved?.minTier).toBe("proactive");
				expect(store.getChannelSecret("ch-slack")).toEqual({
					appToken: "xapp-1-secret-token",
					botToken: "xoxb-secret-token",
				});

				const discordSaved = updatedExec.messagingChannels.find(c => c.id === "ch-discord");
				expect(discordSaved?.mode).toBe("gateway");
				expect(discordSaved?.botToken).toBeUndefined();
				expect(discordSaved?.botTokenConfigured).toBe(true);
				expect(discordSaved?.intents).toBe(37377);
				expect(store.getChannelSecret("ch-discord")).toEqual({ botToken: "discord-bot-secret" });

				const feishuSaved = updatedExec.messagingChannels.find(c => c.id === "ch-feishu");
				expect(feishuSaved?.mode).toBe("ws");
				expect(feishuSaved?.appId).toBe("cli_abc123");
				expect(feishuSaved?.appSecret).toBeUndefined();
				expect(feishuSaved?.appSecretConfigured).toBe(true);
				expect(feishuSaved?.domain).toBe("lark");
				expect(store.getChannelSecret("ch-feishu")).toEqual({ appSecret: "feishu-app-secret" });

				// External vault provider encrypted persistence & token preservation/clearing.
				store.setExternalVaultProviderConfig("1password", {
					enabled: true,
					vault: "Engineering",
					serviceAccountToken: "ops_super_secret_token_99",
					timeoutMs: 7500,
				});
				const rawProviderSetting = store.getSetting("external_vault_provider:1password") ?? "";
				expect(rawProviderSetting).not.toContain("ops_super_secret_token_99");
				expect(store.getExternalVaultProviderConfig("1password")).toEqual({
					enabled: true,
					binaryPath: null,
					vault: "Engineering",
					sessionToken: null,
					serviceAccountToken: "ops_super_secret_token_99",
					timeoutMs: 7500,
				});
				// Disabling without resending token preserves encrypted token; explicit null clears it.
				store.setExternalVaultProviderConfig("1password", { enabled: false, vault: "Engineering" });
				expect(store.getExternalVaultProviderConfig("1password")?.serviceAccountToken).toBe(
					"ops_super_secret_token_99",
				);
				store.setExternalVaultProviderConfig("1password", { enabled: false, serviceAccountToken: null });
				expect(store.getExternalVaultProviderConfig("1password")?.serviceAccountToken).toBeNull();

				// Memory V2: CJK recall, kind + includeInvalidated filtering, and conflict candidates.
				const cjkMem = store.addMemoryItem({
					scope: "bot",
					scopeId: chief.id,
					kind: "preference",
					content: "项目默认使用 pnpm 包管理器构建前端",
					keywords: ["pnpm", "包管理器"],
				});
				const oldPort = store.addMemoryItem({
					scope: "bot",
					scopeId: chief.id,
					kind: "fact",
					content: "Local dev server listens on port 8080",
				});
				store.supersedeMemoryItem(oldPort.item.id, {
					content: "Local dev server listens on port 9090",
				});

				const cjkHits = store.listMemories({ kind: "preference", query: "包管理器" });
				expect(cjkHits.some(m => m.id === cjkMem.item.id)).toBe(true);
				const activeFacts = store.listMemories({ kind: "fact" });
				expect(activeFacts.some(m => m.id === oldPort.item.id)).toBe(false);
				const allFacts = store.listMemories({ kind: "fact", includeInvalidated: true });
				expect(allFacts.some(m => m.id === oldPort.item.id)).toBe(true);

				const conflicts = store.findMemoryConflictCandidates(
					"bot",
					chief.id,
					"项目不再使用 pnpm 包管理器，改用 bun 构建前端",
					{ keywords: ["pnpm", "包管理器"] },
				);
				expect(conflicts.some(c => c.item.id === cjkMem.item.id && c.hasPolarityShift)).toBe(true);

				// Prune aged mcp_call_logs alongside pruneOldData(30, now).
				const now = Date.now();
				const oldTs = now - 45 * 24 * 60 * 60_000;
				const grantRes = store.createMcpGrant({
					name: "Retention Grant",
					allowedActions: ["read_status"],
					allowedBotIds: [chief.id],
				});
				store.recordMcpGrantCallLog({
					grantId: grantRes.grant.id,
					botId: chief.id,
					action: "list_bots",
					toolName: "list_bots",
					ok: true,
					durationMs: 5,
					createdAt: oldTs,
				});
				store.recordMcpGrantCallLog({
					grantId: grantRes.grant.id,
					botId: chief.id,
					action: "list_bots",
					toolName: "list_bots",
					ok: true,
					durationMs: 7,
					createdAt: now,
				});
				store.pruneOldData(30, now);
				const remainingLogs = store.listMcpGrantLogs(grantRes.grant.id, 10);
				expect(remainingLogs).toHaveLength(1);
				expect(remainingLogs[0]?.durationMs).toBe(7);
			} finally {
				store.close();
			}
		} finally {
			await fs.rm(rootDir, { recursive: true, force: true });
		}
	});

	it("UX-C03: rejects workspace spend caps below $0.01 while accepting >= $0.01 and null (unlimited)", () => {
		const store = new LocalBotStore(":memory:");
		try {
			expect(() => store.updateWorkspaceSettings({ dailySpendCapUsd: 0 })).toThrow(/dailySpendCapUsd.*0\.01/);
			expect(() => store.updateWorkspaceSettings({ dailySpendCapUsd: -5 })).toThrow(/dailySpendCapUsd.*0\.01/);
			expect(() => store.updateWorkspaceSettings({ dailySpendCapUsd: 0.005 })).toThrow(/dailySpendCapUsd.*0\.01/);
			expect(() => store.updateWorkspaceSettings({ dailySpendCapUsd: Number.NaN })).toThrow(
				/dailySpendCapUsd.*0\.01/,
			);
			expect(() => store.updateWorkspaceSettings({ monthlySpendCapUsd: 0 })).toThrow(/monthlySpendCapUsd.*0\.01/);
			expect(() => store.updateWorkspaceSettings({ monthlySpendCapUsd: -1 })).toThrow(/monthlySpendCapUsd.*0\.01/);
			expect(() => store.updateWorkspaceSettings({ monthlySpendCapUsd: 0.009 })).toThrow(
				/monthlySpendCapUsd.*0\.01/,
			);

			const set = store.updateWorkspaceSettings({ dailySpendCapUsd: 0.01, monthlySpendCapUsd: 12.5 });
			expect(set.dailySpendCapUsd).toBe(0.01);
			expect(set.monthlySpendCapUsd).toBe(12.5);

			// Invalid patch must not overwrite previously persisted caps.
			expect(() => store.updateWorkspaceSettings({ dailySpendCapUsd: 0 })).toThrow(/dailySpendCapUsd/);
			expect(store.getWorkspaceSettings().dailySpendCapUsd).toBe(0.01);

			// Explicit null clears caps to unlimited.
			const cleared = store.updateWorkspaceSettings({ dailySpendCapUsd: null, monthlySpendCapUsd: null });
			expect(cleared.dailySpendCapUsd).toBeUndefined();
			expect(cleared.monthlySpendCapUsd).toBeUndefined();
		} finally {
			store.close();
		}
	});

	it("Wave 6: listTargetSummaries aligns DM & group unread SQL with custom routines, upward Chief handoffs, companion/worker suppression, and silent noops", () => {
		const store = new LocalBotStore(":memory:");
		try {
			const chief = store.ensureChiefBot("/tmp/work");
			const worker = store.createBot({ name: "Analyst", instructions: "Analyze" });
			const group = store.createGroup({
				name: "Ops Group",
				memberIds: [chief.id, worker.id],
				adminBotId: chief.id,
				mode: "admin",
			});
			const baseCutoff = Date.now() - 10_000;
			store.markTargetRead(`bot:${chief.id}`, baseCutoff);
			store.markTargetRead(`bot:${worker.id}`, baseCutoff);
			store.markTargetRead(`group:${group.id}`, baseCutoff);

			const customRoutine = store.createRoutine(
				{
					botId: worker.id,
					name: "Daily Analyst Digest",
					prompt: "Summarize metrics",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					mode: "full",
					track: "custom",
					suppressNoop: true,
				},
				Date.now() + 60_000,
			);
			const heartbeatRoutine = store.createRoutine(
				{
					botId: chief.id,
					name: "Quiet Heartbeat",
					prompt: "Check health",
					schedule: { kind: "interval", everyMs: 1_800_000, anchor: Date.now() },
					mode: "heartbeat",
					track: "custom",
					suppressNoop: true,
				},
				Date.now() + 60_000,
			);
			const groupCustomRoutine = store.createRoutine(
				{
					botId: worker.id,
					name: "Group Digest",
					prompt: "Post digest",
					schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
					mode: "full",
					track: "custom",
					suppressNoop: true,
					targetGroupId: group.id,
				},
				Date.now() + 60_000,
			);

			// 1. Custom non-heartbeat routine with substantive output -> counts as unread (+1 on worker)
			const customRun = store.createRun(worker.id, "routine", customRoutine.id, null);
			store.addMessage(worker.id, "assistant", "Revenue rose 12% today.", customRun.id, { source: "routine" });
			// 2. Silent sentinel noops on custom routine -> excluded (0), matching asymmetric BOT_SILENT_SENTINEL_RE.
			store.addMessage(worker.id, "assistant", "[HEARTBEAT_OK]", customRun.id, { source: "routine" });
			store.addMessage(worker.id, "assistant", "**[PASS]**", customRun.id, { source: "routine" });
			store.addMessage(worker.id, "assistant", "> [noop].", customRun.id, { source: "routine" });
			store.addMessage(worker.id, "assistant", "`[NO_OP]`!", customRun.id, { source: "routine" });
			// Asymmetric edge cases (leading '.' or trailing '>') are NOT silent sentinels per BOT_SILENT_SENTINEL_RE.
			store.addMessage(worker.id, "assistant", ".[HEARTBEAT_OK]", customRun.id, { source: "routine" });
			store.addMessage(worker.id, "assistant", "[PASS]>", customRun.id, { source: "routine" });
			// 3. Internal worker handoff (is_main = 0, source='handoff', work_ref='W1', sender_bot_id=null) -> excluded (0)
			const workerHandoffRun = store.createRun(worker.id, "routine", customRoutine.id, null);
			store.addMessage(worker.id, "assistant", "Internal worker handoff reply", workerHandoffRun.id, {
				source: "handoff",
				workRef: "W1",
			});

			// 4. Upward sub-bot-to-Chief handoff (is_main = 1, work_ref='W2', custom routineId) -> counts on Chief (+1)
			const chiefUpwardRun = store.createRun(chief.id, "routine", customRoutine.id, null);
			store.addMessage(chief.id, "assistant", "Analyst report delivered to Chief.", chiefUpwardRun.id, {
				source: "handoff",
				workRef: "W2",
			});
			// 5. Companion RPC plumbing on Chief (work_ref='companion:xyz') -> excluded (0)
			const chiefCompanionRun = store.createRun(chief.id, "message", null, null);
			store.addMessage(chief.id, "assistant", "Companion RPC reply", chiefCompanionRun.id, {
				source: "handoff",
				workRef: "companion:xyz",
			});
			// 6. T3 track:proactive_exec, heartbeat routine, and untyped background routine -> excluded (0)
			const t3Run = store.createRun(chief.id, "routine", "track:proactive_exec", null);
			store.addMessage(chief.id, "assistant", "Silent T3 reflection", t3Run.id, { source: "routine" });
			const hbRun = store.createRun(chief.id, "routine", heartbeatRoutine.id, null);
			store.addMessage(chief.id, "assistant", "Heartbeat note", hbRun.id, { source: "routine" });
			const untypedRun = store.createRun(chief.id, "routine", null, null);
			store.addMessage(chief.id, "assistant", "Untyped background note", untypedRun.id, { source: "routine" });

			// 7. Group custom non-heartbeat routine -> counts (+1), while silent sentinels / T3 / heartbeat / untyped stay 0.
			const groupCustomRun = store.createRun(worker.id, "routine", groupCustomRoutine.id, group.id);
			store.addGroupMessage(
				group.id,
				"bot",
				worker.id,
				"Weekly group KPI summary",
				[],
				"visible",
				groupCustomRun.id,
			);
			store.addGroupMessage(group.id, "bot", worker.id, "[PASS]", [], "visible", groupCustomRun.id);
			store.addGroupMessage(group.id, "bot", chief.id, "T3 group post", [], "visible", t3Run.id);
			store.addGroupMessage(group.id, "bot", chief.id, "HB group post", [], "visible", hbRun.id);
			store.addGroupMessage(group.id, "bot", chief.id, "Untyped group post", [], "visible", untypedRun.id);

			const summaries = store.listTargetSummaries();
			expect(summaries[`bot:${worker.id}`]?.unreadCount).toBe(3);
			expect(summaries[`bot:${chief.id}`]?.unreadCount).toBe(1);
			expect(summaries[`group:${group.id}`]?.unreadCount).toBe(1);
		} finally {
			store.close();
		}
	});
});
