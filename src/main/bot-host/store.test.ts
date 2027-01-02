import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BotStore } from "./store";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) {
		cleanup();
	}
});

function createTempStore(): { store: BotStore; dbPath: string } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-bot-store-test-"));
	const dbPath = path.join(dir, "bot-host.db");
	const store = new BotStore(dbPath);
	cleanups.push(() => {
		store.close();
		fs.rmSync(dir, { recursive: true, force: true });
	});
	return { store, dbPath };
}

describe("BotStore audit wave regressions", () => {
	test("P1-52: unifies ownerBotId and adminBotId without forcing memberIds[0] in everyone mode", () => {
		const { store } = createTempStore();
		const botA = store.createBot({ name: "Alpha" });
		const botB = store.createBot({ name: "Beta" });
		const botC = store.createBot({ name: "Gamma" });

		// Explicit adminBotId: null + mode: "everyone" stays null (no forced memberIds[0])
		const everyoneGroup = store.createGroup({
			name: "Open Room",
			memberIds: [botA.id, botB.id],
			mode: "everyone",
			adminBotId: null,
		});
		expect(everyoneGroup.adminBotId).toBeNull();
		expect(everyoneGroup.ownerBotId).toBeNull();

		// Explicit ownerBotId propagates on createGroup
		const ownedGroup = store.createGroup({
			name: "Owned Room",
			memberIds: [botA.id, botB.id, botC.id],
			mode: "admin",
			adminBotId: botA.id,
			ownerBotId: botB.id,
		});
		expect(ownedGroup.ownerBotId).toBe(botB.id);
		expect(ownedGroup.adminBotId).toBe(botA.id);

		// updateGroup({ adminBotId }) syncs ownerBotId when ownerBotId is omitted
		const synced = store.updateGroup(ownedGroup.id, { adminBotId: botC.id })!;
		expect(synced.adminBotId).toBe(botC.id);
		expect(synced.ownerBotId).toBe(botC.id);

		// setGroupOwner(id, null) preserves adminBotId (backwards-compat contract)
		const clearedOwner = store.setGroupOwner(ownedGroup.id, null)!;
		expect(clearedOwner.ownerBotId).toBeNull();
		expect(clearedOwner.adminBotId).toBe(botC.id);

		// Removing current admin in everyone mode clears admin/owner to null rather than forcing memberIds[0]
		const switchedEveryone = store.updateGroup(ownedGroup.id, {
			mode: "everyone",
			memberIds: [botA.id, botB.id],
		})!;
		expect(switchedEveryone.adminBotId).toBeNull();
		expect(switchedEveryone.ownerBotId).toBeNull();

		// Deleting admin bot in admin mode falls back to remaining member; in everyone mode clears to null
		const adminGroup = store.createGroup({
			name: "Admin Only",
			memberIds: [botA.id, botB.id],
			mode: "admin",
			adminBotId: botA.id,
		});
		const everyoneOwned = store.createGroup({
			name: "Everyone With Owner",
			memberIds: [botA.id, botB.id],
			mode: "everyone",
			adminBotId: botA.id,
		});
		store.deleteBot(botA.id);
		const adminAfterDelete = store.getGroup(adminGroup.id)!;
		expect(adminAfterDelete.adminBotId).toBe(botB.id);
		expect(adminAfterDelete.ownerBotId).toBe(botB.id);
		const everyoneAfterDelete = store.getGroup(everyoneOwned.id)!;
		expect(everyoneAfterDelete.adminBotId).toBeNull();
		expect(everyoneAfterDelete.ownerBotId).toBeNull();
	});

	test("P1-53: listTargetSummaries excludes mid-session war-room messages and syncWithOrigin sessions from group unread counts", async () => {
		const { store } = createTempStore();
		const botA = store.createBot({ name: "Lead" });
		const botB = store.createBot({ name: "Worker" });
		const group = store.createGroup({ name: "War Room", memberIds: [botA.id, botB.id] });

		const normalSession = store.createGroupSession({
			groupId: group.id,
			groupName: group.name,
			topic: "Normal discussion",
			status: "running",
			maxRounds: 2,
			participantIds: [botA.id, botB.id],
			syncWithOrigin: false,
		});
		const syncedSession = store.createGroupSession({
			groupId: group.id,
			groupName: group.name,
			topic: "Origin-synced war room",
			status: "running",
			maxRounds: 2,
			participantIds: [botA.id, botB.id],
			syncWithOrigin: true,
		});

		const normalRun = store.createRun(botA.id, "message", null, group.id);
		const debateRun = store.createRun(botB.id, "message", null, group.id);
		const synthRun = store.createRun(botA.id, "message", null, group.id);
		const syncedRun = store.createRun(botA.id, "message", null, group.id);

		// 1) Normal chat message (no session) -> SHOULD count
		const m1 = store.addGroupMessage(group.id, "bot", botA.id, "Standalone update", [], "visible", normalRun.id);
		await Bun.sleep(5);
		// 2) Mid-session non-synthesis message -> MUST NOT count
		store.addGroupMessage(group.id, "bot", botB.id, "Round 1 debate", [], "visible", debateRun.id, undefined, {
			sessionId: normalSession.id,
			round: 1,
			stance: "critique",
		});
		// 3) Final synthesis in non-synced session -> SHOULD count
		store.addGroupMessage(group.id, "bot", botA.id, "Final synthesis", [], "visible", synthRun.id, undefined, {
			sessionId: normalSession.id,
			round: 2,
			stance: "synthesis",
		});
		// 4) Synthesis in syncWithOrigin=true session -> MUST NOT count (already synced to DM)
		store.addGroupMessage(group.id, "bot", botA.id, "Synced synthesis", [], "visible", syncedRun.id, undefined, {
			sessionId: syncedSession.id,
			round: 2,
			stance: "synthesis",
		});

		// Without read cursor
		const summaryNoCursor = store.listTargetSummaries()[`group:${group.id}`];
		expect(summaryNoCursor).toBeDefined();
		expect(summaryNoCursor!.unreadCount).toBe(2);

		// With read cursor right at m1 -> only the non-synced synthesis remains unread (1)
		store.markTargetRead(`group:${group.id}`, m1.createdAt);
		const summaryWithCursor = store.listTargetSummaries()[`group:${group.id}`];
		expect(summaryWithCursor!.unreadCount).toBe(1);
	});

	test("P1-54: listGroupMessages() distributes per-group quota fairly without starving quiet groups", () => {
		const { store } = createTempStore();
		const bot = store.createBot({ name: "Reporter" });
		const noisy = store.createGroup({ name: "Noisy", memberIds: [bot.id] });
		const quiet = store.createGroup({ name: "Quiet", memberIds: [bot.id] });

		// Quiet group gets 2 older messages first
		store.addGroupMessage(quiet.id, "bot", bot.id, "quiet-1");
		store.addGroupMessage(quiet.id, "bot", bot.id, "quiet-2");
		// Noisy group gets 20 newer messages
		for (let i = 0; i < 20; i += 1) {
			store.addGroupMessage(noisy.id, "bot", bot.id, `noisy-${i}`);
		}

		const combined = store.listGroupMessages(undefined, 10);
		const quietCount = combined.filter(m => m.groupId === quiet.id).length;
		const noisyCount = combined.filter(m => m.groupId === noisy.id).length;
		expect(quietCount).toBe(2);
		expect(noisyCount).toBe(5);
	});

	test("P1-63: getDailyRoutineCountsByBot excludes heartbeat track runs", () => {
		const { store } = createTempStore();
		const chief = store.ensureChiefBot();
		const hbRoutine = store.createRoutine(
			{
				botId: chief.id,
				name: "T1 Heartbeat",
				prompt: "Check heartbeat",
				schedule: { kind: "interval", everyMs: 900_000, anchor: Date.now() },
				track: "heartbeat",
			},
			Date.now() + 900_000,
		);
		const customRoutine = store.createRoutine(
			{
				botId: chief.id,
				name: "Daily Digest",
				prompt: "Build digest",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: Date.now() },
				track: "custom",
			},
			Date.now() + 3_600_000,
		);
		const now = Date.now();
		const r1 = store.createRun(chief.id, "routine", hbRoutine.id);
		const r2 = store.createRun(chief.id, "routine", hbRoutine.id);
		const r3 = store.createRun(chief.id, "routine", customRoutine.id);
		const rSynthetic = store.createRun(chief.id, "routine", "track:heartbeat");
		store.recordRoutineOutcome(hbRoutine.id, chief.id, now, "succeeded", r1.id, now);
		store.recordRoutineOutcome(hbRoutine.id, chief.id, now + 1, "succeeded", r2.id, now + 1);
		store.recordRoutineOutcome(customRoutine.id, chief.id, now + 2, "succeeded", r3.id, now + 2);
		store.recordRoutineOutcome("track:heartbeat", chief.id, now + 3, "succeeded", rSynthetic.id, now + 3);

		const counts = store.getDailyRoutineCountsByBot(now - 60_000);
		expect(counts[chief.id]).toBe(1);
		expect(store.countBotRoutineRunsSince(chief.id, now - 60_000, { excludeTracks: ["heartbeat"] })).toBe(1);
	});

	test("P1-22: deleteRoutine and deleteGroup transactionally close linked agent_waits", () => {
		const { store } = createTempStore();
		const bot = store.createBot({ name: "Watcher" });
		const group = store.createGroup({ name: "Ops", memberIds: [bot.id] });
		const routine = store.createRoutine(
			{
				botId: bot.id,
				name: "Poll CI",
				prompt: "Check CI",
				schedule: { kind: "interval", everyMs: 600_000, anchor: Date.now() },
			},
			Date.now() + 600_000,
		);

		const routineWait = store.createAgentWait({
			botId: bot.id,
			requestSummary: "Wait for CI routine",
			note: "check build",
			wakeSource: "routine",
			routineId: routine.id,
			expiresAt: Date.now() + 3_600_000,
		});
		const groupWait = store.createAgentWait({
			botId: bot.id,
			groupId: group.id,
			requestSummary: "Wait for group consensus",
			note: "group wait",
			wakeSource: "check_back",
			expiresAt: Date.now() + 3_600_000,
		});

		const closedByRoutine = store.deleteRoutine(routine.id);
		expect(closedByRoutine.map(w => w.id)).toEqual([routineWait.id]);
		expect(store.getAgentWait(routineWait.id)?.status).toBe("closed");

		const closedByGroup = store.deleteGroup(group.id);
		expect(closedByGroup.map(w => w.id)).toEqual([groupWait.id]);
		const refreshedGroupWait = store.getAgentWait(groupWait.id)!;
		expect(refreshedGroupWait.status).toBe("closed");
		expect(refreshedGroupWait.groupId).toBeNull();
	});

	test("P1-70: expireStaleDeferredApprovalsReturning & expireStaleHumanRequestsReturning skip in-flight ids and support reconciliation", () => {
		const { store } = createTempStore();
		const bot = store.createBot({ name: "Chief" });
		const oldTs = Date.now() - 10 * 24 * 3_600_000;

		const defInFlight = store.enqueueDeferredApproval({
			botId: bot.id,
			title: "In-flight approval",
			actionSummary: "Deploy prod",
			toolName: "bash",
			argsJson: "{}",
			riskCategory: "high_risk",
			tainted: false,
		});
		const defStale = store.enqueueDeferredApproval({
			botId: bot.id,
			title: "Stale approval",
			actionSummary: "Old action",
			toolName: "bash",
			argsJson: "{}",
			riskCategory: "high_risk",
			tainted: false,
		});
		const hrInFlight = store.createHumanRequest({
			botId: bot.id,
			kind: "decision",
			title: "Confirm A?",
			reason: "Please confirm action A",
		});
		const hrStale = store.createHumanRequest({
			botId: bot.id,
			kind: "decision",
			title: "Confirm B?",
			reason: "Please confirm action B",
		});

		const now = Date.now();
		const expiredDefs = store.expireStaleDeferredApprovalsReturning(1_000, now + 10_000, new Set([defInFlight.id]));
		expect(expiredDefs.map(d => d.id)).toEqual([defStale.id]);
		expect(store.getDeferredApproval(defInFlight.id)?.status).toBe("pending");
		expect(store.getDeferredApproval(defStale.id)?.status).toBe("expired");

		// Reconciling an externally expired approval back to approved succeeds
		const reconciled = store.reconcileExpiredDeferredApprovalToApproved(defStale.id, "executed cleanly");
		expect(reconciled?.status).toBe("approved");
		expect(reconciled?.resolutionNote).toBe("executed cleanly");

		const expiredHrs = store.expireStaleHumanRequestsReturning(1_000, now + 10_000, new Set([hrInFlight.id]));
		expect(expiredHrs.map(h => h.id)).toEqual([hrStale.id]);
		expect(store.getHumanRequest(hrInFlight.id)?.status).toBe("pending");
		expect(store.getHumanRequest(hrStale.id)?.status).toBe("expired");
		void oldTs;
	});

	test("P1-72: validates quietHours.timezone and falls back safely in syncChiefExecutiveRoutines", () => {
		const { store, dbPath } = createTempStore();
		const chief = store.ensureChiefBot();

		expect(() =>
			store.updateExecutiveSettings({
				quietHours: { timezone: "UTC+8" },
			}),
		).toThrow(/Invalid timezone/i);
		expect(() =>
			store.updateExecutiveSettings({
				quietHours: { timezone: "Asia/Beijing" },
			}),
		).toThrow(/Invalid timezone/i);

		const updated = store.updateExecutiveSettings({
			quietHours: { timezone: "Asia/Shanghai", enabled: true, startHour: 23, endHour: 8 },
		});
		expect(updated.quietHours.timezone).toBe("Asia/Shanghai");

		// Even if a legacy corrupt timezone is stored on disk, syncChiefExecutiveRoutines falls back instead of returning nextRunAt=null
		const rawDb = new Database(dbPath);
		const corruptSettings = { ...updated, quietHours: { ...updated.quietHours, timezone: "Bad/Zone" } };
		rawDb
			.query("INSERT OR REPLACE INTO settings (key, value) VALUES ('executive_settings', ?)")
			.run(JSON.stringify(corruptSettings));
		rawDb.close();

		const synced = store.syncChiefExecutiveRoutines(chief.id, corruptSettings);
		const proactive = synced.find(r => r.track === "proactive_exec");
		expect(proactive).toBeDefined();
		expect(proactive!.nextRunAt).not.toBeNull();
	});

	test("P2-18, F-08, W2-05, W2-07, W2-18: searchMessages threadId, active pairing code check, hot indexes, deleteBot cleanup, and pruneOldData", () => {
		const { store, dbPath } = createTempStore();
		const bot = store.createBot({ name: "Indexer" });
		const rootMsg = store.addMessage(bot.id, "user", "unique-main-needle in root DM", null, { threadId: null });
		const { thread } = store.createBranchThread(bot.id, rootMsg.id, "Feature Branch");
		store.addMessage(bot.id, "assistant", "unique-branch-needle in branch", null, { threadId: thread.id });

		const branchHits = store.searchMessages("unique-branch-needle");
		expect(branchHits.length).toBe(1);
		expect(branchHits[0]!.threadId).toBe(thread.id);

		const mainHits = store.searchMessages("unique-main-needle");
		expect(mainHits.some(h => !h.threadId)).toBe(true);
		expect(mainHits.some(h => h.threadId === thread.id)).toBe(true);

		// F-08: hasActivePairingCode reflects consumption
		const minted = store.createPairingCode(60_000);
		expect(store.hasActivePairingCode(minted.code)).toBe(true);
		expect(store.consumePairingCode(minted.code)).toBe(true);
		expect(store.hasActivePairingCode(minted.code)).toBe(false);

		// W2-05: PRAGMA foreign_keys = ON & hot indexes exist
		const rawDb = new Database(dbPath, { readonly: true });
		const indexNames = new Set(
			(rawDb.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
				r => r.name,
			),
		);
		rawDb.close();
		expect(indexNames.has("idx_runs_created_desc")).toBe(true);
		expect(indexNames.has("idx_runs_state")).toBe(true);
		expect(indexNames.has("idx_tool_steps_run_started")).toBe(true);
		expect(indexNames.has("idx_approvals_run_state")).toBe(true);
		expect(indexNames.has("idx_mcp_idempotency_created")).toBe(true);

		// W2-07: pruneOldData prunes old mcp_idempotency and closed agent_waits
		const grant = store.createMcpGrant({
			name: "Prune Grant",
			allowedActions: ["read_status"],
			allowedBotIds: ["*"],
		});
		const nowMs = Date.now();
		store.insertIdempotencyInFlight({
			grantId: grant.grant.id,
			toolName: "ask_bot",
			requestId: "req-old",
			argsHash: "hash-1",
			status: "in_flight",
			resultJson: null,
			createdAt: nowMs,
		});
		store.completeIdempotency(grant.grant.id, "ask_bot", "req-old", JSON.stringify({ ok: true }));
		const closedWait = store.createAgentWait({
			botId: bot.id,
			requestSummary: "Old closed wait",
			note: "done",
			wakeSource: "manual",
			expiresAt: nowMs + 60_000,
		});
		store.closeAgentWait(closedWait.id, "closed", "done");

		const rwDb = new Database(dbPath);
		const ancient = nowMs - 100 * 86_400_000;
		rwDb.query("UPDATE mcp_idempotency SET created_at = ? WHERE request_id = 'req-old'").run(ancient);
		rwDb.query("UPDATE agent_waits SET updated_at = ? WHERE id = ?").run(ancient, closedWait.id);
		rwDb.close();

		store.pruneOldData(30);
		expect(store.getIdempotency(grant.grant.id, "ask_bot", "req-old")).toBeNull();
		expect(store.getAgentWait(closedWait.id)).toBeNull();

		// W2-18: deleteBot cleans bot_thinking_level setting and linked bot_feedback_events
		store.setSetting(`bot_thinking_level:${bot.id}`, "high");
		const briefing = store.createBriefing({
			botId: bot.id,
			tier: "digest",
			title: "Cleanup briefing",
			summary: "Summary",
			bodyMd: "Body",
			topicTags: ["ops"],
		});
		store.recordFeedback({ briefingId: briefing.id, topicTags: ["ops"], signal: "opened" });
		store.deleteBot(bot.id);
		expect(store.getSetting(`bot_thinking_level:${bot.id}`)).toBeNull();
		const checkDb = new Database(dbPath, { readonly: true });
		const remainingFeedback = checkDb
			.query("SELECT COUNT(*) AS cnt FROM bot_feedback_events WHERE briefing_id = ?")
			.get(briefing.id) as { cnt: number };
		checkDb.close();
		expect(remainingFeedback.cnt).toBe(0);
	});

	test("W2-06 & F-12: listTargetSummaries handles huge inline base64 attachments without full JSON parse and extendAgentWait advances open waits only", () => {
		const { store } = createTempStore();
		const bot = store.createBot({ name: "MediaBot" });
		const bigPreviewUrl = `data:image/png;base64,${"A".repeat(400_000)}`;
		const run = store.createRun(bot.id, "message");
		store.addMessage(bot.id, "assistant", "", run.id, {
			attachments: [
				{
					id: "att-big",
					kind: "image",
					name: "big-shot.png",
					mimeType: "image/png",
					size: 300_000,
					previewUrl: bigPreviewUrl,
				},
			],
		});

		const summary = store.listTargetSummaries()[`bot:${bot.id}`];
		expect(summary).toBeDefined();
		expect(summary!.lastPreview).toBe("[big-shot.png]");
		expect(summary!.unreadCount).toBe(1);

		// F-12: extendAgentWait extends open waits and returns null for closed waits
		const now = Date.now();
		const wait = store.createAgentWait({
			botId: bot.id,
			requestSummary: "Pending review",
			note: "Check PR",
			wakeSource: "manual",
			expiresAt: now + 3_600_000,
		});
		const extended = store.extendAgentWait(wait.id, 24, now);
		expect(extended).not.toBeNull();
		expect(extended!.expiresAt).toBe(now + 25 * 3_600_000);

		store.closeAgentWait(wait.id, "closed");
		expect(store.extendAgentWait(wait.id, 12, now)).toBeNull();
	});

	test("UX-C02 & UX-C03: updateExecutiveSettings clears channel filters/allowlists/intents on explicit empty/null sentinels, and updateWorkspaceSettings rejects spend caps < $0.01", () => {
		const { store } = createTempStore();

		// UX-C02: Seed Discord + Slack channels with routing filters, allowlists, minTier, and Discord intents
		const seeded = store.updateExecutiveSettings({
			messagingChannels: [
				{
					id: "disc-1",
					kind: "discord",
					name: "Ops Discord",
					enabled: true,
					mode: "gateway",
					botToken: "discord-token-1",
					intents: 37376,
					botIds: ["bot-a"],
					groupIds: ["grp-a"],
					eventTypes: ["briefing", "approval"],
					minTier: "urgent",
					allowedChannelIds: ["111"],
					allowedUserIds: ["222"],
					updatedAt: Date.now(),
				},
			],
		});
		const discInitial = seeded.messagingChannels.find(c => c.id === "disc-1");
		expect(discInitial?.botIds).toEqual(["bot-a"]);
		expect(discInitial?.groupIds).toEqual(["grp-a"]);
		expect(discInitial?.eventTypes).toEqual(["briefing", "approval"]);
		expect(discInitial?.minTier).toBe("urgent");
		expect(discInitial?.allowedChannelIds).toEqual(["111"]);
		expect(discInitial?.allowedUserIds).toEqual(["222"]);
		expect(discInitial?.intents).toBe(37376);

		// Omitting fields preserves previous values (partial update safety)
		const preserved = store.updateExecutiveSettings({
			messagingChannels: [
				{
					id: "disc-1",
					kind: "discord",
					name: "Ops Discord Renamed",
					enabled: true,
					mode: "gateway",
					updatedAt: Date.now(),
				},
			],
		});
		const discPreserved = preserved.messagingChannels.find(c => c.id === "disc-1");
		expect(discPreserved?.botIds).toEqual(["bot-a"]);
		expect(discPreserved?.intents).toBe(37376);
		expect(discPreserved?.minTier).toBe("urgent");

		// Explicit clear sentinels ([], null, "") MUST clear instead of snapping back to prev!
		const cleared = store.updateExecutiveSettings({
			messagingChannels: [
				{
					id: "disc-1",
					kind: "discord",
					name: "Ops Discord Renamed",
					enabled: true,
					mode: "gateway",
					botIds: [],
					groupIds: [],
					eventTypes: [],
					minTier: "",
					allowedChannelIds: [],
					allowedUserIds: [],
					intents: null,
					updatedAt: Date.now(),
				},
			],
		});
		const discCleared = cleared.messagingChannels.find(c => c.id === "disc-1");
		expect(discCleared?.botIds).toBeUndefined();
		expect(discCleared?.groupIds).toBeUndefined();
		expect(discCleared?.eventTypes).toBeUndefined();
		expect(discCleared?.minTier).toBeUndefined();
		expect(discCleared?.allowedChannelIds).toBeUndefined();
		expect(discCleared?.allowedUserIds).toBeUndefined();
		expect(discCleared?.intents).toBeUndefined();

		const liveCleared = store.getChannelConfigs().find(c => c.id === "disc-1");
		expect(liveCleared?.kind).toBe("discord");
		if (liveCleared?.kind === "discord") {
			expect(liveCleared.botIds).toBeUndefined();
			expect(liveCleared.eventTypes).toBeUndefined();
			expect(liveCleared.minTier).toBeUndefined();
			expect(liveCleared.allowedChannelIds).toBeUndefined();
			expect(liveCleared.allowedUserIds).toBeUndefined();
			expect(liveCleared.intents).toBeUndefined();
		}

		// UX-C03: Reject spend caps < $0.01 (including 0 and negative); allow null and >= 0.01
		expect(() => store.updateWorkspaceSettings({ dailySpendCapUsd: 0 })).toThrow(/0\.01/);
		expect(() => store.updateWorkspaceSettings({ dailySpendCapUsd: -5 })).toThrow(/0\.01/);
		expect(() => store.updateWorkspaceSettings({ monthlySpendCapUsd: 0 })).toThrow(/0\.01/);
		expect(() => store.updateWorkspaceSettings({ monthlySpendCapUsd: 0.005 })).toThrow(/0\.01/);
		const okWs = store.updateWorkspaceSettings({ dailySpendCapUsd: 0.01, monthlySpendCapUsd: 25 });
		expect(okWs.dailySpendCapUsd).toBe(0.01);
		expect(okWs.monthlySpendCapUsd).toBe(25);
		const unlimitedWs = store.updateWorkspaceSettings({ dailySpendCapUsd: null, monthlySpendCapUsd: null });
		expect(unlimitedWs.dailySpendCapUsd).toBeNull();
		expect(unlimitedWs.monthlySpendCapUsd).toBeNull();
	});

	test("Wave 6: listTargetSummaries aligns DM & group unread counts with isSilentUnreadBotRun, isInternalHandoffUnreadSuppressed, and noop sentinel filtering", () => {
		const { store } = createTempStore();
		const chief = store.ensureChiefBot();
		const subBot = store.createBot({ name: "Analyst", parentBotId: chief.id });
		const group = store.createGroup({
			name: "Daily Ops",
			memberIds: [chief.id, subBot.id],
			ownerBotId: chief.id,
		});
		const baseTs = Date.now() - 10_000;
		store.markTargetRead(`bot:${chief.id}`, baseTs);
		store.markTargetRead(`bot:${subBot.id}`, baseTs);
		store.markTargetRead(`group:${group.id}`, baseTs);

		const customSubRoutine = store.createRoutine(
			{
				botId: subBot.id,
				name: "Daily KPI Report",
				prompt: "Summarize daily KPIs",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: baseTs },
				track: "custom",
				mode: "full",
				suppressNoop: true,
				targetGroupId: group.id,
				enabled: true,
			},
			baseTs + 3_600_000,
		);
		const heartbeatRoutine = store.createRoutine(
			{
				botId: chief.id,
				name: "Quiet Heartbeat",
				prompt: "Check quietly",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: baseTs },
				track: "custom",
				mode: "heartbeat",
				suppressNoop: false,
				enabled: true,
			},
			baseTs + 3_600_000,
		);
		const execUuidRoutine = store.createRoutine(
			{
				botId: chief.id,
				name: "Proactive Exec",
				prompt: "Background T3 patrol",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: baseTs },
				track: "proactive_exec",
				mode: "full",
				suppressNoop: false,
				enabled: true,
			},
			baseTs + 3_600_000,
		);

		// 1. Custom non-heartbeat routine with suppressNoop=true & targetGroupId: substantive DM counts as unread, wrapped noops do not
		const customDmRun = store.createRun(subBot.id, "routine", customSubRoutine.id);
		store.addMessage(subBot.id, "assistant", "Revenue grew 14% WoW.", customDmRun.id, { source: "routine" });
		store.addMessage(subBot.id, "assistant", "  **[HEARTBEAT_OK]**! ", customDmRun.id, { source: "routine" });
		store.addMessage(subBot.id, "assistant", "`[pass]`.", customDmRun.id, { source: "routine" });
		store.addMessage(subBot.id, "assistant", "_[NO_OP]_。", customDmRun.id, { source: "routine" });

		// 2. Sub-bot internal handoff stays 0, while upward sub-bot handoff to Chief (is_main=1) counts!
		const workerHandoffRun = store.createRun(subBot.id, "routine", customSubRoutine.id);
		store.addMessage(subBot.id, "assistant", "Internal worker handoff note", workerHandoffRun.id, {
			source: "handoff",
			workRef: "W2",
		});

		const chiefUpwardRun = store.createRun(chief.id, "routine", customSubRoutine.id);
		store.addMessage(chief.id, "assistant", "Received Analyst KPI summary: +14% WoW.", chiefUpwardRun.id, {
			source: "handoff",
			workRef: "W1",
		});
		// Companion RPC handoff on Chief MUST remain suppressed even with is_main=1
		store.addMessage(chief.id, "assistant", "Internal companion RPC response", chiefUpwardRun.id, {
			source: "handoff",
			workRef: "companion:mac-mini:chief",
		});

		// 3. Executive tracks (track:* and UUID track != 'custom'), heartbeat mode, and untyped routine (routineId=null) stay 0
		const trackPrefixRun = store.createRun(chief.id, "routine", "track:proactive_exec");
		store.addMessage(chief.id, "assistant", "Silent track prefix output", trackPrefixRun.id, { source: "routine" });
		const execUuidRun = store.createRun(chief.id, "routine", execUuidRoutine.id);
		store.addMessage(chief.id, "assistant", "Silent executive UUID routine output", execUuidRun.id, {
			source: "routine",
		});
		const hbRun = store.createRun(chief.id, "routine", heartbeatRoutine.id);
		store.addMessage(chief.id, "assistant", "Heartbeat status text", hbRun.id, { source: "routine" });
		const untypedRoutineRun = store.createRun(chief.id, "routine", null);
		store.addMessage(chief.id, "assistant", "Untyped check-back output", untypedRoutineRun.id, {
			source: "routine",
		});

		// 4. Group unread: custom non-heartbeat routine visible post + non-sync synthesis count; noops & silent tracks/heartbeat stay 0
		const customGroupRun = store.createRun(subBot.id, "routine", customSubRoutine.id, group.id);
		store.addGroupMessage(
			group.id,
			"bot",
			subBot.id,
			"Daily Ops KPI update ready.",
			[],
			"visible",
			customGroupRun.id,
		);
		store.addGroupMessage(group.id, "bot", subBot.id, "**[HEARTBEAT_OK]**", [], "visible", customGroupRun.id);
		store.addGroupMessage(group.id, "bot", subBot.id, "[PASS]", [], "visible", customGroupRun.id);

		const customSession = store.createGroupSession({
			groupId: group.id,
			groupName: group.name,
			initiatedByBotId: chief.id,
			originRunId: customGroupRun.id,
			topic: "Custom routine roundtable",
			maxRounds: 1,
			participantIds: [chief.id, subBot.id],
			syncWithOrigin: false,
		});
		store.addGroupMessage(
			group.id,
			"bot",
			subBot.id,
			"Mid-session input",
			[],
			"visible",
			customGroupRun.id,
			undefined,
			{
				sessionId: customSession.id,
				round: 1,
				stance: "input",
			},
		);
		store.addGroupMessage(
			group.id,
			"bot",
			chief.id,
			"Custom roundtable synthesis conclusion.",
			[],
			"visible",
			customGroupRun.id,
			undefined,
			{ sessionId: customSession.id, round: 1, stance: "synthesis" },
		);

		// Silent group posts (executive track, heartbeat, untyped routine, and executive-origin synthesis) stay excluded
		const silentGroupRun = store.createRun(chief.id, "routine", "track:proactive_exec", group.id);
		store.addGroupMessage(group.id, "bot", chief.id, "Silent T3 group update", [], "visible", silentGroupRun.id);
		const hbGroupRun = store.createRun(chief.id, "routine", heartbeatRoutine.id, group.id);
		store.addGroupMessage(group.id, "bot", chief.id, "Silent heartbeat group note", [], "visible", hbGroupRun.id);
		const untypedGroupRun = store.createRun(chief.id, "routine", null, group.id);
		store.addGroupMessage(group.id, "bot", chief.id, "Silent untyped group note", [], "visible", untypedGroupRun.id);
		const silentSession = store.createGroupSession({
			groupId: group.id,
			groupName: group.name,
			initiatedByBotId: chief.id,
			originRunId: silentGroupRun.id,
			topic: "Silent T3 roundtable",
			maxRounds: 1,
			participantIds: [chief.id, subBot.id],
			syncWithOrigin: false,
		});
		store.addGroupMessage(
			group.id,
			"bot",
			chief.id,
			"Silent T3 roundtable synthesis",
			[],
			"visible",
			null,
			undefined,
			{ sessionId: silentSession.id, round: 1, stance: "synthesis", companionLabel: "Mac · Scout" },
		);

		const summaries = store.listTargetSummaries();
		expect(summaries[`bot:${subBot.id}`]?.unreadCount).toBe(1);
		expect(summaries[`bot:${chief.id}`]?.unreadCount).toBe(1);
		expect(summaries[`group:${group.id}`]?.unreadCount).toBe(2);
	});
});
