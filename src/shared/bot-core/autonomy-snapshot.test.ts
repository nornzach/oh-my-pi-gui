import { describe, expect, it } from "vitest";
import type {
	BotAuditEntry,
	BotEvolutionEntry,
	BotInnerThought,
	BotManagedExtensionInfo,
	BotOpenLoop,
	BotProfile,
	BotRoutine,
	BotRun,
	BotToolStep,
} from "../bot-protocol";
import { defaultExecutiveSettings } from "../bot-protocol";
import {
	buildAutonomySnapshot,
	CIRCUIT_BREAKER_THRESHOLD,
	classifyAutonomyAudit,
	classifyAutonomyTool,
} from "./autonomy-snapshot";

const NOW = 1_770_000_000_000;

const CHIEF: BotProfile = {
	id: "bot-chief",
	name: "Chief",
	isMain: true,
	role: "Chief of Staff",
	avatar: "bot",
	instructions: "Coordinate everything.",
	model: "anthropic/claude-sonnet-4",
	engine: "omp",
	approvalMode: "full-auto",
	status: "ready",
	createdAt: NOW - 86_400_000,
	updatedAt: NOW - 86_400_000,
};

const WORKER: BotProfile = {
	...CHIEF,
	id: "bot-worker",
	name: "Researcher",
	isMain: false,
	role: "Researcher",
};

describe("autonomy-snapshot", () => {
	it("classifies autonomous tools and audit actions across all categories", () => {
		expect(classifyAutonomyTool("self_extend")).toBe("self_extend");
		expect(classifyAutonomyTool("evolution_ledger")).toBe("self_extend");
		expect(classifyAutonomyTool("bot_lab")).toBe("bot_lab");
		expect(classifyAutonomyTool("self_tune")).toBe("self_tune");
		expect(classifyAutonomyTool("shadow_advisor")).toBe("advisor");
		expect(classifyAutonomyTool("brain_write")).toBe("brain");
		expect(classifyAutonomyTool("open_loop")).toBe("brain");
		expect(classifyAutonomyTool("user_activity_digest")).toBe("perception");
		expect(classifyAutonomyTool("group_convene")).toBe("collab");
		expect(classifyAutonomyTool("local_bot_invoke")).toBe("collab");
		expect(classifyAutonomyTool("read")).toBeNull();

		expect(classifyAutonomyAudit("self_extend.watchdog_quarantine")).toBe("self_extend");
		expect(classifyAutonomyAudit("bot_lab.write_script")).toBe("bot_lab");
		expect(classifyAutonomyAudit("track.heartbeat.trigger")).toBe("track");
		expect(classifyAutonomyAudit("executive.track.weekly_evolution")).toBe("track");
		expect(classifyAutonomyAudit("speculative.merge")).toBe("collab");
		expect(classifyAutonomyAudit("budget.daily_exceeded")).toBe("self_tune");
		expect(classifyAutonomyAudit("file.read")).toBeNull();
	});

	it("builds 4 tracks, deduplicates mirroring audit rows, preserves watchdog quarantines, and sorts subconscious queues", () => {
		const routines: BotRoutine[] = [
			{
				id: "rt-t1",
				botId: CHIEF.id,
				name: "T1 Lightweight Patrol",
				prompt: "Patrol",
				schedule: { kind: "interval", everyMs: 3_600_000, anchor: NOW - 3_600_000 },
				enabled: true,
				nextRunAt: NOW + 900_000,
				consecutiveFailures: 0,
				track: "heartbeat",
				createdAt: NOW - 10_000_000,
				updatedAt: NOW - 10_000_000,
			},
			{
				id: "rt-t2",
				botId: CHIEF.id,
				name: "T2 Sleep-Dream",
				prompt: "Consolidate",
				schedule: { kind: "interval", everyMs: 21_600_000, anchor: NOW - 21_600_000 },
				enabled: true,
				nextRunAt: NOW + 7_200_000,
				consecutiveFailures: 5,
				track: "sleep_dream",
				createdAt: NOW - 10_000_000,
				updatedAt: NOW - 10_000_000,
			},
			{
				id: "rt-t3",
				botId: CHIEF.id,
				name: "T3 Proactive Exec",
				prompt: "Execute",
				schedule: { kind: "interval", everyMs: 7_200_000, anchor: NOW - 7_200_000 },
				enabled: false,
				nextRunAt: null,
				consecutiveFailures: 0,
				track: "proactive_exec",
				createdAt: NOW - 10_000_000,
				updatedAt: NOW - 10_000_000,
			},
		];

		const runs: BotRun[] = [
			{
				id: "run-t1-live",
				botId: CHIEF.id,
				routineId: "rt-t1",
				trigger: "routine",
				state: "running",
				createdAt: NOW - 5_000,
				startedAt: NOW - 4_000,
				endedAt: null,
				error: null,
				model: "anthropic/claude-sonnet-4",
				inputTokens: 1200,
				outputTokens: 300,
				costUsd: 0.012,
				turns: 2,
			},
			{
				id: "run-t2-fail",
				botId: CHIEF.id,
				routineId: "rt-t2",
				trigger: "routine",
				state: "failed",
				createdAt: NOW - 60_000,
				startedAt: NOW - 59_000,
				endedAt: NOW - 50_000,
				error: "Upstream timeout",
				model: "anthropic/claude-sonnet-4",
				inputTokens: 500,
				outputTokens: 50,
				cacheReadTokens: 200,
				cacheWriteTokens: 50,
				costUsd: 0.004,
				turns: 1,
			},
			{
				id: "run-chat-1",
				botId: WORKER.id,
				routineId: null,
				trigger: "message",
				state: "succeeded",
				createdAt: NOW - 20_000,
				startedAt: NOW - 20_000,
				endedAt: NOW - 15_000,
				error: null,
			},
		];

		const toolSteps: BotToolStep[] = [
			{
				id: "step-adv",
				botId: CHIEF.id,
				runId: "run-t1-live",
				toolName: "shadow_advisor",
				args: { action: "refine", scopeAssessment: "too_narrow", round: 1 },
				state: "succeeded",
				outputPreview: "Broadened scope to cover Docker backend.",
				startedAt: NOW - 3_000,
				endedAt: NOW - 2_000,
			},
			{
				id: "step-ext",
				botId: CHIEF.id,
				runId: "run-t1-live",
				toolName: "self_extend",
				args: { action: "forge_extension", slug: "github-watcher" },
				state: "succeeded",
				outputPreview: "Forged extension github-watcher (canary passed).",
				startedAt: NOW - 2_500,
				endedAt: NOW - 1_500,
			},
			{
				id: "step-worker-lab",
				botId: WORKER.id,
				runId: "run-chat-1",
				toolName: "bot_lab",
				args: { action: "start_service", service_name: "price-poller" },
				state: "succeeded",
				outputPreview: "Started PID 4242",
				startedAt: NOW - 18_000,
				endedAt: NOW - 17_000,
			},
			{
				id: "step-noise",
				botId: CHIEF.id,
				runId: "run-t1-live",
				toolName: "read",
				args: { path: "README.md" },
				state: "succeeded",
				outputPreview: "ok",
				startedAt: NOW - 3_500,
				endedAt: NOW - 3_400,
			},
		];

		const audit: BotAuditEntry[] = [
			// Duplicate of step-adv on same run -> should be deduped
			{
				id: "aud-adv-dup",
				botId: CHIEF.id,
				runId: "run-t1-live",
				action: "shadow_advisor",
				decision: "info",
				detail: "refine (too_narrow): Broadened scope",
				createdAt: NOW - 2_100,
			},
			// Duplicate of step-ext on same run -> should be deduped
			{
				id: "aud-ext-dup",
				botId: CHIEF.id,
				runId: "run-t1-live",
				action: "self_extend.forge_extension",
				decision: "allow",
				detail: "github-watcher",
				createdAt: NOW - 1_600,
			},
			// Watchdog quarantine MUST NEVER be deduped!
			{
				id: "aud-quarantine",
				botId: CHIEF.id,
				runId: "run-t1-live",
				action: "self_extend.watchdog_quarantine",
				decision: "error",
				detail: "Quarantined broken-ext after 2 consecutive boot failures",
				createdAt: NOW - 1_000,
			},
			// Duplicate track trigger for run-t1-live -> deduped
			{
				id: "aud-track-dup",
				botId: CHIEF.id,
				runId: "run-t1-live",
				action: "track.heartbeat.trigger",
				decision: "info",
				detail: "T1 Lightweight Patrol",
				createdAt: NOW - 4_900,
			},
			// Non-autonomous audit noise -> ignored
			{
				id: "aud-file-read",
				botId: CHIEF.id,
				runId: "run-t1-live",
				action: "file.read",
				decision: "info",
				detail: "README.md",
				createdAt: NOW - 3_450,
			},
		];

		const extensions: BotManagedExtensionInfo[] = [
			{
				slug: "github-watcher",
				kind: "extension",
				enabled: true,
				quarantineReason: null,
				filePath: "/tmp/ext/github-watcher.ts",
				updatedAt: NOW - 1_500,
			},
			{
				slug: "broken-ext",
				kind: "extension",
				enabled: false,
				quarantined: true,
				quarantineReason: "Crashed twice during boot",
				filePath: "/tmp/ext/broken-ext.ts",
				updatedAt: NOW - 10_000,
			},
		];

		const evolutions: BotEvolutionEntry[] = [
			{
				id: "evo-1",
				botId: CHIEF.id,
				kind: "extension",
				target: "github-watcher",
				hypothesis: "Monitor PR comments automatically",
				commitSha: "abcdef123456",
				status: "verified_kept",
				outcomeNote: "Reduced manual checks",
				createdAt: NOW - 1_200,
				reviewedAt: NOW - 500,
			},
		];

		const openLoops: BotOpenLoop[] = [
			{
				id: "loop-overdue",
				botId: CHIEF.id,
				topic: "PR #42 review",
				kind: "project_followup",
				summary: "Check CI",
				whyItMatters: "Blocking release",
				status: "active",
				checkIntervalMin: 60,
				nextCheckAt: NOW - 60_000,
				lastCheckedAt: NOW - 3_600_000,
				lastNotifiedAt: null,
				lastSnapshot: null,
				ownerBotId: CHIEF.id,
				sourceRef: null,
				salience: 0.8,
				createdAt: NOW - 10_000_000,
				updatedAt: NOW - 60_000,
			},
			{
				id: "loop-future",
				botId: CHIEF.id,
				topic: "Weekly digest",
				kind: "interest_watch",
				summary: "Watch releases",
				whyItMatters: "Stay updated",
				status: "active",
				checkIntervalMin: 1440,
				nextCheckAt: NOW + 3_600_000,
				lastCheckedAt: null,
				lastNotifiedAt: null,
				lastSnapshot: null,
				ownerBotId: CHIEF.id,
				sourceRef: null,
				salience: 0.5,
				createdAt: NOW - 10_000_000,
				updatedAt: NOW - 60_000,
			},
		];

		const innerThoughts: BotInnerThought[] = [
			{
				id: "th-low",
				botId: CHIEF.id,
				thought: "Minor cleanup idea",
				category: "insight",
				salience: 0.4,
				novelty: 0.5,
				interruptCost: 0.2,
				linkedLoopId: null,
				status: "pending",
				expiresAt: null,
				createdAt: NOW - 5_000,
			},
			{
				id: "th-high",
				botId: CHIEF.id,
				thought: "Detect flaky test pattern",
				category: "risk",
				salience: 0.92,
				novelty: 0.8,
				interruptCost: 0.3,
				linkedLoopId: "loop-overdue",
				status: "pending",
				expiresAt: null,
				createdAt: NOW - 10_000,
			},
		];

		const snap = buildAutonomySnapshot({
			now: NOW,
			hostMode: "local",
			executiveSettings: defaultExecutiveSettings(),
			inQuietHours: false,
			bots: [CHIEF, WORKER],
			routines,
			runs,
			toolSteps,
			audit,
			extensions,
			evolutions,
			openLoops,
			innerThoughts,
		});

		// Tracks: always 4 in canonical order
		expect(CIRCUIT_BREAKER_THRESHOLD).toBe(5);
		expect(snap.tracks.map(t => t.track)).toEqual(["heartbeat", "sleep_dream", "proactive_exec", "weekly_evolution"]);
		expect(snap.tracks[0]?.running).toBe(true);
		expect(snap.tracks[0]?.activeRunId).toBe("run-t1-live");
		expect(snap.tracks[1]?.circuitBroken).toBe(true);
		expect(snap.tracks[1]?.lastRun?.error).toBe("Upstream timeout");
		expect(snap.tracks[1]?.lastRun?.durationMs).toBe(9_000);
		// P2-13: cacheReadTokens + cacheWriteTokens are preserved & included in recentCalls total tokens
		expect(snap.tracks[1]?.lastRun?.inputTokens).toBe(500);
		expect(snap.tracks[1]?.lastRun?.outputTokens).toBe(50);
		expect(snap.tracks[1]?.lastRun?.cacheReadTokens).toBe(200);
		expect(snap.tracks[1]?.lastRun?.cacheWriteTokens).toBe(50);
		expect(snap.recentCalls.find(c => c.id === "run:run-t2-fail")?.tokens).toBe(800);
		expect(snap.tracks[2]?.enabled).toBe(false);
		expect(snap.tracks[3]?.lastRun).toBeNull();

		// Recent calls: deduped properly, watchdog quarantine preserved, noise excluded
		const callNames = snap.recentCalls.map(c => c.name);
		expect(callNames).toContain("self_extend.watchdog_quarantine");
		expect(callNames).toContain("shadow_advisor");
		expect(callNames).toContain("self_extend");
		expect(callNames).toContain("bot_lab");
		expect(callNames).toContain("track:heartbeat");
		expect(callNames).toContain("track:sleep_dream");
		expect(callNames).not.toContain("read");
		expect(callNames).not.toContain("file.read");
		expect(callNames.filter(n => n === "shadow_advisor")).toHaveLength(1);
		expect(callNames.filter(n => n === "self_extend.forge_extension")).toHaveLength(0);

		// Quarantined extension sorted first
		expect(snap.extensions[0]?.slug).toBe("broken-ext");
		expect(snap.extensions[0]?.quarantined).toBe(true);

		// Subconscious metrics & ordering
		expect(snap.subconscious.activeLoopsCount).toBe(2);
		expect(snap.subconscious.overdueLoopsCount).toBe(1);
		expect(snap.subconscious.openLoops[0]?.id).toBe("loop-overdue");
		expect(snap.subconscious.pendingThoughtsCount).toBe(2);
		expect(snap.subconscious.innerThoughts[0]?.id).toBe("th-high");

		// P1-71: Scoping to WORKER strictly isolates tracks & recentCalls to WORKER (never leaks Chief's routines/runs)
		const workerSnap = buildAutonomySnapshot({
			now: NOW,
			hostMode: "local",
			botId: WORKER.id,
			executiveSettings: defaultExecutiveSettings(),
			bots: [CHIEF, WORKER],
			routines,
			runs,
			toolSteps,
			audit,
		});
		expect(workerSnap.recentCalls.map(c => c.name)).toEqual(["bot_lab"]);
		expect(workerSnap.tracks[0]?.botId).toBe(WORKER.id);
		expect(workerSnap.tracks[0]?.botName).toBe("Researcher");
		expect(workerSnap.tracks[0]?.running).toBe(false);
		expect(workerSnap.tracks[0]?.lastRun).toBeNull();
		expect(workerSnap.tracks[1]?.circuitBroken).toBe(false);

		// P1-71: circuitBreaker threshold is strictly 5 (4 failures is NOT broken; 5 failures IS broken)
		const fourFailSnap = buildAutonomySnapshot({
			now: NOW,
			hostMode: "local",
			executiveSettings: defaultExecutiveSettings(),
			bots: [CHIEF],
			routines: routines.map(r => (r.id === "rt-t2" ? { ...r, consecutiveFailures: 4 } : r)),
			runs,
			toolSteps: [],
			audit: [],
		});
		expect(fourFailSnap.tracks[1]?.circuitBroken).toBe(false);
	});

	it("links audit-triggered manual track runs with null routineId, hydrates trackRunSteps, and emits evolution timeline items", () => {
		const manualT4Run: BotRun = {
			id: "run-t4-manual",
			botId: CHIEF.id,
			routineId: null,
			trigger: "manual",
			state: "succeeded",
			createdAt: NOW - 40_000,
			startedAt: NOW - 39_000,
			endedAt: NOW - 30_000,
			error: null,
		};
		const t4Audit: BotAuditEntry = {
			id: "aud-t4",
			botId: CHIEF.id,
			runId: manualT4Run.id,
			action: "executive.track.weekly_evolution",
			decision: "info",
			detail: "Executive Track: weekly_evolution",
			createdAt: NOW - 39_500,
		};
		const t4Step: BotToolStep = {
			id: "step-t4-brain",
			botId: CHIEF.id,
			runId: manualT4Run.id,
			toolName: "brain_write",
			args: { path: "MEMORY.md" },
			state: "succeeded",
			outputPreview: "Updated memory",
			startedAt: NOW - 35_000,
			endedAt: NOW - 34_000,
		};
		const evo: BotEvolutionEntry = {
			id: "evo-direct",
			botId: CHIEF.id,
			kind: "soul",
			target: "SOUL.md",
			hypothesis: "Be more concise in daily updates",
			status: "verified_kept",
			outcomeNote: "Higher user ratings",
			createdAt: NOW - 20_000,
			reviewedAt: NOW - 15_000,
		};

		const snap = buildAutonomySnapshot({
			now: NOW,
			hostMode: "remote",
			hostBackend: "docker",
			bots: [CHIEF],
			routines: [],
			runs: [manualT4Run],
			toolSteps: [],
			trackRunStepsByRunId: { [manualT4Run.id]: [t4Step] },
			audit: [t4Audit],
			evolutions: [evo],
			brainCommits: [
				{
					sha: "abcdef0123456789",
					shortSha: "abcdef01",
					message: "Self-edit SOUL.md",
					author: "Chief",
					date: new Date(NOW - 15_000).toISOString(),
					files: ["SOUL.md"],
				},
			],
		});

		const t4 = snap.tracks.find(tr => tr.track === "weekly_evolution");
		expect(t4?.lastRun?.id).toBe(manualT4Run.id);
		expect(t4?.lastRunSteps?.map(s => s.id)).toEqual([t4Step.id]);
		expect(snap.recentCalls.some(c => c.id === `run:${manualT4Run.id}` && c.name === "track:weekly_evolution")).toBe(
			true,
		);
		expect(snap.recentCalls.some(c => c.source === "evolution" && c.name === "evolution:soul")).toBe(true);
		expect(snap.brainCommits).toHaveLength(1);
		expect(snap.hostBackend).toBe("docker");
	});

	it("classifies retry, ephemeral reclamation, and swarm audits, deduplicates swarm_fanout vs swarm.fanout, and summarizes orchestration tool args", () => {
		expect(classifyAutonomyTool("wait_work")).toBe("collab");
		expect(classifyAutonomyTool("swarm_fanout")).toBe("collab");

		expect(classifyAutonomyAudit("run.retry")).toBe("track");
		expect(classifyAutonomyAudit("run.resume_retry")).toBe("track");
		expect(classifyAutonomyAudit("run.session_healed")).toBe("track");
		expect(classifyAutonomyAudit("run.model_failover")).toBe("track");
		expect(classifyAutonomyAudit("run.phoenix_resurrect")).toBe("track");
		expect(classifyAutonomyAudit("run.phoenix_exhausted")).toBe("track");
		expect(classifyAutonomyAudit("bot.ephemeral_reclaimed")).toBe("collab");
		expect(classifyAutonomyAudit("bot.retired")).toBe("collab");
		expect(classifyAutonomyAudit("bot.retire")).toBe("collab");
		expect(classifyAutonomyAudit("swarm.fanout")).toBe("collab");
		expect(classifyAutonomyAudit("swarm.wave_wake")).toBe("collab");
		expect(classifyAutonomyAudit("swarm.wave_cap")).toBe("collab");
		expect(classifyAutonomyAudit("delegation.auto_recover_wake")).toBe("collab");

		const toolSteps: BotToolStep[] = [
			{
				id: "step-fanout",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				toolName: "swarm_fanout",
				args: {
					tasks: [{ goal: "A" }, { goal: "B" }, { goal: "C" }, { goal: "D" }],
					on_complete: "wake_each",
					group: "Release Squad",
				},
				state: "succeeded",
				outputPreview: "Dispatched 4 parallel tasks",
				startedAt: NOW - 10_000,
				endedAt: NOW - 9_500,
			},
			{
				id: "step-fanout-minimal",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				toolName: "swarm_fanout",
				args: {},
				state: "succeeded",
				outputPreview: "ok",
				startedAt: NOW - 9_400,
				endedAt: NOW - 9_300,
			},
			{
				id: "step-dispatch",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				toolName: "dispatch_work",
				args: { to: "Researcher", summary: "Audit v2 API docs" },
				state: "succeeded",
				outputPreview: "Started #W1",
				startedAt: NOW - 9_000,
				endedAt: NOW - 8_800,
			},
			{
				id: "step-delegate",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				toolName: "delegate_work",
				args: { to: "Prototyper", goal: "Fix flaky parser test" },
				state: "succeeded",
				outputPreview: "All green",
				startedAt: NOW - 8_500,
				endedAt: NOW - 8_000,
			},
			{
				id: "step-wait",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				toolName: "wait_work",
				args: { mode: "any", work_refs: ["W1", "W2", "W3"] },
				state: "succeeded",
				outputPreview: "W1 settled",
				startedAt: NOW - 7_500,
				endedAt: NOW - 7_000,
			},
			{
				id: "step-stop",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				toolName: "stop_bot",
				args: { bot: "worker-2" },
				state: "succeeded",
				outputPreview: "Stopped",
				startedAt: NOW - 6_500,
				endedAt: NOW - 6_400,
			},
			{
				id: "step-retire",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				toolName: "retire_bot",
				args: { bot_id: "bot-temp-9", reason: "Wave complete" },
				state: "succeeded",
				outputPreview: "Retired",
				startedAt: NOW - 6_000,
				endedAt: NOW - 5_900,
			},
		];

		const audit: BotAuditEntry[] = [
			// Mirror audit of swarm_fanout tool step -> MUST be deduped via canonical ./_ normalization
			{
				id: "aud-swarm-fanout-dup",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "swarm.fanout",
				decision: "allow",
				detail: "4 tasks dispatched",
				createdAt: NOW - 9_600,
			},
			// Mirror audit of retire_bot tool step on same run -> MUST be deduped
			{
				id: "aud-bot-retired-dup",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "bot.retired",
				decision: "allow",
				detail: "Retired bot-temp-9",
				createdAt: NOW - 5_950,
			},
			// Distinct swarm/recovery/lifecycle audit events MUST be preserved
			{
				id: "aud-wave-wake",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "swarm.wave_wake",
				decision: "info",
				detail: "2 workers settled in wave 1",
				createdAt: NOW - 5_000,
			},
			{
				id: "aud-wave-cap",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "swarm.wave_cap",
				decision: "deny",
				detail: "Reached max 40 completion wakes",
				createdAt: NOW - 4_500,
			},
			{
				id: "aud-auto-recover",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "delegation.auto_recover_wake",
				decision: "info",
				detail: "Waking Chief after #W3 failed",
				createdAt: NOW - 4_000,
			},
			{
				id: "aud-run-retry",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "run.retry",
				decision: "info",
				detail: "Attempt 1/3 after stream drop",
				createdAt: NOW - 3_500,
			},
			{
				id: "aud-resume-retry",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "run.resume_retry",
				decision: "info",
				detail: "Resumed interrupted delegation run",
				createdAt: NOW - 3_000,
			},
			{
				id: "aud-session-healed",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "run.session_healed",
				decision: "info",
				detail: "Auto-healed poisoned multimodal session context",
				createdAt: NOW - 2_500,
			},
			{
				id: "aud-model-failover",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "run.model_failover",
				decision: "info",
				detail: "Failed over from anthropic/claude-sonnet-4 to openai/gpt-4o",
				createdAt: NOW - 2_400,
			},
			{
				id: "aud-phoenix-resurrect",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "run.phoenix_resurrect",
				decision: "info",
				detail: "Phoenix resurrection attempt 1/3 scheduled after stall",
				createdAt: NOW - 2_300,
			},
			{
				id: "aud-phoenix-exhausted",
				botId: CHIEF.id,
				runId: "run-swarm-1",
				action: "run.phoenix_exhausted",
				decision: "error",
				detail: "Phoenix exhausted 3/3 resurrection attempts",
				createdAt: NOW - 2_200,
			},
			{
				id: "aud-ephemeral-reclaim",
				botId: WORKER.id,
				runId: null,
				action: "bot.ephemeral_reclaimed",
				decision: "info",
				detail: "Reclaimed idle ephemeral worker after 120s grace window",
				createdAt: NOW - 2_000,
			},
			// Standalone retire audit without a matching tool step MUST appear
			{
				id: "aud-standalone-retire",
				botId: CHIEF.id,
				runId: null,
				action: "bot.retire",
				decision: "allow",
				detail: "Manual retire of TempWorker",
				createdAt: NOW - 1_000,
			},
		];

		const snap = buildAutonomySnapshot({
			now: NOW,
			hostMode: "local",
			bots: [CHIEF, WORKER],
			routines: [],
			runs: [],
			toolSteps,
			audit,
		});

		// Zero duplicate swarm_fanout / swarm.fanout rows
		const fanoutRows = snap.recentCalls.filter(c => c.name === "swarm_fanout" || c.name === "swarm.fanout");
		expect(fanoutRows).toHaveLength(2); // step-fanout + step-fanout-minimal; aud-swarm-fanout-dup removed!
		expect(fanoutRows.every(c => c.source === "tool")).toBe(true);
		expect(fanoutRows.find(c => c.id === "tool:step-fanout")?.summary).toBe(
			"4 tasks · wake_each · group: Release Squad",
		);
		expect(fanoutRows.find(c => c.id === "tool:step-fanout-minimal")?.summary).not.toBeNull();

		// Human-readable orchestration tool summaries
		expect(snap.recentCalls.find(c => c.id === "tool:step-dispatch")?.summary).toBe(
			"→ Researcher: Audit v2 API docs",
		);
		expect(snap.recentCalls.find(c => c.id === "tool:step-delegate")?.summary).toBe(
			"→ Prototyper: Fix flaky parser test",
		);
		expect(snap.recentCalls.find(c => c.id === "tool:step-wait")?.summary).toBe("any · 3 refs");
		expect(snap.recentCalls.find(c => c.id === "tool:step-stop")?.summary).toBe("worker-2");
		expect(snap.recentCalls.find(c => c.id === "tool:step-retire")?.summary).toBe("bot-temp-9 · Wave complete");

		// Duplicate bot.retired on same run deduped, while standalone bot.retire and all lifecycle/retry audits remain
		expect(snap.recentCalls.some(c => c.id === "audit:aud-bot-retired-dup")).toBe(false);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-standalone-retire" && c.category === "collab")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-wave-wake" && c.category === "collab")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-wave-cap" && c.category === "collab")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-auto-recover" && c.category === "collab")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-run-retry" && c.category === "track")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-resume-retry" && c.category === "track")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-session-healed" && c.category === "track")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-model-failover" && c.category === "track")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-phoenix-resurrect" && c.category === "track")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-phoenix-exhausted" && c.category === "track")).toBe(true);
		expect(snap.recentCalls.some(c => c.id === "audit:aud-ephemeral-reclaim" && c.category === "collab")).toBe(true);
	});
});
