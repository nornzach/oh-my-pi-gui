import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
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
});
