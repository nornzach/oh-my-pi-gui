import { describe, expect, it } from "vitest";
import {
	BOT_ROLE_PRESETS,
	defaultChiefInstructions,
	getPresetById,
	isLegacyDefaultChiefInstructions,
} from "../bot-presets";
import {
	ACTIVITY_SOURCE_IDS,
	type BotOpenLoop,
	type BotProfile,
	type BotRoutine,
	type CompanionNodeInfo,
	defaultExecutiveSettings,
} from "../bot-protocol";
import {
	ARCHIVIST_CONSTITUTION,
	ARCHIVIST_CONSTITUTION_ZH,
	CHIEF_LIVING_CONSTITUTION,
	CODE_WATCHER_CONSTITUTION,
	CODE_WATCHER_CONSTITUTION_ZH,
	HEARTBEAT_TRACK_PROMPT,
	PROACTIVE_EXEC_TRACK_PROMPT,
	PROTOTYPER_CONSTITUTION,
	RESEARCHER_CONSTITUTION,
	SLEEP_DREAM_TRACK_PROMPT,
	WEEKLY_EVOLUTION_TRACK_PROMPT,
} from "./prompts";
import { BOT_ROUTINE_HOST_TOOL } from "./routine-tool";
import {
	botHostToolDefinitions,
	buildBotIdentityPrompt,
	buildSituationalBrief,
	filterToolsForTrustZone,
	isReadOnlyHostToolCall,
	parseBotConfigToolArgs,
	parseCreateBotToolArgs,
	parseExecutionModeArg,
	parseRelativeOrIsoSince,
	STATIC_TEAM_RULES,
	shouldIncludeBriefingExcerpts,
	wrapRoutinePrompt,
} from "./team-tools";

function makeBot(overrides: Partial<BotProfile> = {}): BotProfile {
	return {
		id: "bot-chief",
		name: "Chief",
		avatar: "CH",
		role: "Personal Chief of Staff",
		isMain: true,
		instructions: defaultChiefInstructions("en"),
		model: "anthropic/claude-sonnet-4",
		engine: "omp",
		status: "ready",
		approvalMode: "executive-auto",
		trustZone: "privileged",
		autonomyTrack: "executive",
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

function makeRoutine(overrides: Partial<BotRoutine> = {}): BotRoutine {
	return {
		id: "r-1",
		botId: "bot-chief",
		name: "Executive Routine",
		prompt: "Run checks.",
		schedule: { kind: "interval", everyMs: 3_600_000, anchor: 1 },
		enabled: true,
		nextRunAt: 3_600_001,
		createdAt: 1,
		updatedAt: 1,
		...overrides,
	};
}

describe("team-tools 4-layer prompts, host tools, presets & CaMeL filtering", () => {
	it("keeps STATIC_TEAM_RULES lean for specialists while Chief prompt documents full capabilities and brainContext", () => {
		for (const universalToken of [
			"bot_save_skill",
			"set_execution_mode",
			"speculativeWorktree",
			"executionMode:",
			"[HEARTBEAT_OK]",
			"quarantined",
			"bot_remember",
			"bot_recall",
			"omp_plugins",
		]) {
			expect(STATIC_TEAM_RULES).toContain(universalToken);
		}
		// Non-main / specialist universal base MUST NOT leak Chief-only tools or SOUL.md editing instructions.
		for (const chiefOnlyToken of [
			"self_tune",
			"self_extend",
			"request_human_help",
			"resolve_confirmation",
			"speculative_branch",
			"deliver_briefing",
			"local_bot_invoke",
			"SOUL.md",
			"brain_write",
		]) {
			expect(STATIC_TEAM_RULES, `STATIC_TEAM_RULES must not leak ${chiefOnlyToken}`).not.toContain(chiefOnlyToken);
		}

		const chiefPrompt = buildBotIdentityPrompt(
			makeBot({ instructions: "" }),
			"- [user/preference] Concise output",
			null,
			{
				brainContext: '<brain-context>\n<brain-file name="SOUL.md">Stay honest.</brain-file>\n</brain-context>',
			},
		);
		for (const chiefToken of [
			"check_back",
			"bot_save_skill",
			"open_loop",
			"inner_thought",
			"deliver_briefing",
			"brain_read",
			"brain_write",
			"brain_history",
			"user_activity_digest",
			"user_activity_read",
			"set_execution_mode",
			"speculativeWorktree",
			"norn-m",
			"mesh_list_nodes",
			"local_activity_query",
			"local_bot_invoke",
			"local_memory_sync",
			"executive_telemetry",
			"self_tune",
			"resolve_confirmation",
			"speculative_branch",
			"bot_lab",
			"self_extend",
			"request_human_help",
			"evolution_ledger",
			"retire_bot",
			"executionMode:",
			"[HEARTBEAT_OK]",
			"quarantined",
		]) {
			expect(chiefPrompt, `chiefPrompt missing ${chiefToken}`).toContain(chiefToken);
		}
		expect(CHIEF_LIVING_CONSTITUTION.length).toBeGreaterThanOrEqual(12_000);
		expect(chiefPrompt).toContain("Personal Chief of Staff — Living Operational Constitution");
		expect(chiefPrompt).toContain("## 3. Conversational Rendering & Expression Craft");
		expect(chiefPrompt).toContain("## 5. Autonomous Self-Evolution Protocol");
		expect(chiefPrompt).toContain("## 9. Invisible Plumbing & Chat-Native Interface Rule");
		expect(chiefPrompt).toContain("## 11. Self-Modification, Capability Forging & Safe Core Self-Patching");
		expect(chiefPrompt).toContain("## 12. Exhaust Self-Service First, Then Escalate to Human");
		expect(chiefPrompt).toContain("allow-scripts");
		expect(chiefPrompt).toContain("bun run check && bun run test && bun run build");
		expect(chiefPrompt).toContain("resolve_confirmation");
		expect(chiefPrompt).toContain("speculative_branch");
		expect(chiefPrompt).toContain("evolution_ledger");
		expect(PROTOTYPER_CONSTITUTION).toContain("bun run check && bun run test && bun run build");
		expect(ARCHIVIST_CONSTITUTION).toContain('evolution_ledger(action="list")');
		expect(ARCHIVIST_CONSTITUTION).toContain("verified_kept");
		expect(ARCHIVIST_CONSTITUTION).toContain("rolled_back");
		expect(ARCHIVIST_CONSTITUTION_ZH).toContain('evolution_ledger(action="list")');
		expect(ARCHIVIST_CONSTITUTION).toContain("prompts/*.md");
		expect(PROACTIVE_EXEC_TRACK_PROMPT).toContain("request_human_help");
		expect(PROACTIVE_EXEC_TRACK_PROMPT).toContain('inner_thought(action="act" | "surface" | "dismiss")');
		expect(PROACTIVE_EXEC_TRACK_PROMPT).not.toContain("`acted`");
		expect(PROACTIVE_EXEC_TRACK_PROMPT).not.toContain("`surfaced`");
		expect(PROACTIVE_EXEC_TRACK_PROMPT).toContain("self_extend");
		expect(CHIEF_LIVING_CONSTITUTION).toContain("precheck_command");
		expect(CHIEF_LIVING_CONSTITUTION).not.toContain("precheckCommand");
		expect(CODE_WATCHER_CONSTITUTION).toContain("precheck_command");
		expect(CODE_WATCHER_CONSTITUTION).not.toContain("precheckCommand");
		expect(CODE_WATCHER_CONSTITUTION_ZH).toContain("precheck_command");
		expect(CODE_WATCHER_CONSTITUTION_ZH).not.toContain("precheckCommand");
		expect(BOT_ROUTINE_HOST_TOOL.description).toContain("precheck_command");
		expect(BOT_ROUTINE_HOST_TOOL.description).not.toContain("precheckCommand");
		expect(WEEKLY_EVOLUTION_TRACK_PROMPT).toContain("evolution_ledger");
		expect(WEEKLY_EVOLUTION_TRACK_PROMPT).toContain("retire_bot");
		expect(WEEKLY_EVOLUTION_TRACK_PROMPT).toContain("bot_lab");
		expect(chiefPrompt).toContain("## Transparent Brain Repository");
		expect(chiefPrompt).toContain("Stay honest.");
		expect(chiefPrompt).toContain("## Chief of Staff Executive Responsibilities");
		expect(chiefPrompt).toContain("## Persistent Memory");

		// Specialist sub-threads automatically inherit their deep constitutions without duplication,
		// and NEVER receive Chief-only tool directives or instructions to edit SOUL.md.
		const quarantinedPrompt = buildBotIdentityPrompt(
			makeBot({
				id: "scout",
				name: "Scout",
				role: "Intelligence & Deep Researcher",
				instructions: "Track AI memory papers.",
				isMain: false,
				trustZone: "quarantined",
			}),
		);
		expect(quarantinedPrompt).toContain("Specialist Constitution — Deep Intelligence");
		expect(quarantinedPrompt).toContain("## CaMeL Quarantined Read-Only Boundary");
		expect(quarantinedPrompt).not.toContain("## Chief of Staff Executive Responsibilities");
		expect(quarantinedPrompt).not.toContain("Personal Chief of Staff — Living Operational Constitution");
		for (const chiefOnlyTool of [
			"self_tune",
			"self_extend",
			"request_human_help",
			"resolve_confirmation",
			"speculative_branch",
			"deliver_briefing",
			"local_bot_invoke",
		]) {
			expect(quarantinedPrompt, `quarantined specialist prompt leaked ${chiefOnlyTool}`).not.toContain(
				chiefOnlyTool,
			);
		}

		const privilegedWorkerPrompt = buildBotIdentityPrompt(
			makeBot({
				id: "spark",
				name: "Spark",
				role: "Speculative Prototyper",
				instructions: "Fix failing modules.",
				isMain: false,
				trustZone: "privileged",
			}),
		);
		expect(privilegedWorkerPrompt).toContain("Delegated Sub-Swarm Lifecycle");
		expect(privilegedWorkerPrompt).toContain("parent delegation automatically remains live");
		expect(privilegedWorkerPrompt).toContain("manage_group");
		expect(privilegedWorkerPrompt).toContain("NEVER edit `SOUL.md` directly");
		expect(privilegedWorkerPrompt).not.toContain("evolve `SOUL.md`");
		for (const chiefOnlyTool of [
			"self_tune",
			"self_extend",
			"request_human_help",
			"resolve_confirmation",
			"speculative_branch",
			"deliver_briefing",
			"local_bot_invoke",
		]) {
			expect(privilegedWorkerPrompt, `privileged specialist prompt leaked ${chiefOnlyTool}`).not.toContain(
				chiefOnlyTool,
			);
		}

		const presetScoutPrompt = buildBotIdentityPrompt(
			makeBot({
				id: "scout-preset",
				name: "Scout",
				role: "Intelligence & Deep Researcher",
				instructions: RESEARCHER_CONSTITUTION,
				isMain: false,
				trustZone: "quarantined",
			}),
		);
		// Must not duplicate constitution when already present in bot.instructions
		expect(presetScoutPrompt.split("Specialist Constitution — Deep Intelligence").length - 1).toBe(1);

		for (const [label, promptText] of [
			["RESEARCHER", RESEARCHER_CONSTITUTION],
			["PROTOTYPER", PROTOTYPER_CONSTITUTION],
			["CODE_WATCHER", CODE_WATCHER_CONSTITUTION],
			["ARCHIVIST", ARCHIVIST_CONSTITUTION],
			["T1", HEARTBEAT_TRACK_PROMPT],
			["T2", SLEEP_DREAM_TRACK_PROMPT],
			["T3", PROACTIVE_EXEC_TRACK_PROMPT],
			["T4", WEEKLY_EVOLUTION_TRACK_PROMPT],
		] as const) {
			expect(promptText.length, `${label} constitution should be deep and substantial`).toBeGreaterThanOrEqual(
				2_000,
			);
		}
	});

	it("builds Layer 3 <situational-brief> with time, mesh status, open loops, actions, and learned preferences", () => {
		const now = Date.parse("2026-12-27T14:30:00Z");
		const nodes: CompanionNodeInfo[] = [
			{
				deviceId: "mac-1",
				hostname: "macbook-pro",
				platform: "darwin",
				online: true,
				capabilities: ["orca", "omp", "xcode"],
				lastSeenAt: now - 30_000,
				lastSyncAt: now - 120_000,
			},
		];
		const loops: BotOpenLoop[] = [
			{
				id: "loop-12345678",
				botId: "chief",
				topic: "Letta sleep-time compute",
				kind: "interest_watch",
				summary: "Track benchmarks",
				whyItMatters: "Core memory design",
				status: "active",
				checkIntervalMin: 1440,
				nextCheckAt: now + 3_600_000,
				lastCheckedAt: null,
				lastNotifiedAt: null,
				lastSnapshot: null,
				ownerBotId: null,
				sourceRef: null,
				salience: 0.9,
				createdAt: now - 10_000,
				updatedAt: now - 10_000,
			},
		];

		const longBody1 = `1. Native addon hash cache\n2. ${"Detailed benchmark analysis covering cross-tag build speeds and SHA-256 verification. ".repeat(10)}`;
		const body2 = "1. Tightened CaMeL rules\n2. Added interactive HTML sandbox";
		const body3 = "Should NOT appear as excerpt because only latest 2 briefings include bodyExcerpt";

		const brief = buildSituationalBrief({
			now,
			timezone: "Asia/Shanghai",
			hostSourceRepo: "/Users/zach/AiProject/oh-my-pi",
			companionNodes: nodes,
			activeOpenLoops: loops,
			overdueOpenLoops: [
				{
					...loops[0]!,
					id: "overdue-99999999",
					topic: "Review flaky Windows CI",
					summary: "Build timed out twice",
					sourceRef: "github:pr#42",
					nextCheckAt: now - 7_200_000,
				},
			],
			pendingInnerThoughts: [
				{ content: "Cache native addon hashes across releases", category: "speculative_idea", salience: 0.88 },
			],
			sleepPrecomputeSnippet: "Top theme: tighten CaMeL false positives before Plan 25 release.",
			recentBriefings: [
				{
					id: "brief-abcdef",
					tier: "proactive",
					title: "Native cache prototype ready",
					summary: "All tests green",
					bodyMd: longBody1,
					speculativeBranch: "bot/speculative-cache",
				},
				{
					id: "brief-222222",
					tier: "digest",
					title: "Weekly alignment",
					bodyExcerpt: body2,
				},
				{
					id: "brief-333333",
					tier: "digest",
					title: "Older note",
					bodyMd: body3,
				},
			],
			memoryMcpStatus: [
				{ name: "norn-m", connected: true },
				{ name: "mem0", connected: false },
			],
			vaultSecretNames: ["GITHUB_TOKEN", "LINEAR_API_KEY=should-strip-value"],
			managedExtensions: [
				{ slug: "linear-sync", kind: "extension", enabled: true },
				{
					slug: "broken-hook",
					kind: "extension",
					enabled: false,
					quarantined: true,
					quarantineReason: "SyntaxError",
				},
			],
			runningServices: [
				{ name: "ci-poller", running: true },
				{ name: "rss-worker", running: false, lastError: "ECONNREFUSED" },
			],
			recentEvolutions: [
				{
					id: "evo-12345678",
					kind: "extension",
					target: "linear-sync",
					status: "active",
					hypothesis: "Cuts triage lookup from 3 turns to 1",
				},
			],
			pendingHumanRequests: [
				{ id: "hr-99887766", kind: "secret", title: "Stripe read-only key", secretKeyName: "STRIPE_RO_KEY" },
			],
			recentActions: [{ at: now - 600_000, summary: "Auto-Dream updated MEMORY.md & norn-m" }],
			topicPreferences: {
				topicWeights: { ci: 1.6, crypto: 0.4 },
				recommendedSalienceThreshold: 0.48,
			},
			pendingDeferredApprovals: 2,
			recalledMemory: "- [user/preference] Prefer Chinese replies",
		});

		expect(brief.startsWith("<situational-brief>")).toBe(true);
		expect(brief.endsWith("</situational-brief>")).toBe(true);
		expect(brief).toContain("Asia/Shanghai");
		expect(brief).toContain("host-source-repo: /Users/zach/AiProject/oh-my-pi");
		expect(brief).toContain("vault-secrets: GITHUB_TOKEN, LINEAR_API_KEY");
		expect(brief).not.toContain("should-strip-value");
		expect(brief).toContain("managed-extensions (2):");
		expect(brief).toContain("linear-sync (extension, enabled)");
		expect(brief).toContain("broken-hook (extension, QUARANTINED: SyntaxError)");
		expect(brief).toContain("lab-services (2):");
		expect(brief).toContain("ci-poller (running)");
		expect(brief).toContain("rss-worker (stopped, err=ECONNREFUSED)");
		expect(brief).toContain("recent-evolutions (1):");
		expect(brief).toContain("[evo-1234] (extension, active) linear-sync — Cuts triage lookup from 3 turns to 1");
		expect(brief).toContain("pending-human-requests (1):");
		expect(brief).toContain("[hr-99887] (secret) Stripe read-only key [key=STRIPE_RO_KEY]");
		expect(brief).toContain("macbook-pro(darwin, online");
		expect(brief).toContain("Letta sleep-time compute");
		expect(brief).toContain("Track benchmarks");
		expect(brief).toContain("overdue-open-loops (1)");
		expect(brief).toContain("Review flaky Windows CI");
		expect(brief).toContain("ref=github:pr#42");
		expect(brief).toContain("Build timed out twice");
		expect(brief).toContain("pending-inner-thoughts (1)");
		expect(brief).toContain("Cache native addon hashes");
		expect(brief).toContain("sleep-precompute:");
		expect(brief).toContain("tighten CaMeL false positives");
		expect(brief).toContain("recent-briefings (3)");
		expect(brief).toContain("[branch=bot/speculative-cache]");
		// Audit Fix #6: latest 2 briefings include up to 600 chars of bodyExcerpt; 3rd omits body excerpt.
		expect(brief).toContain("excerpt: 1. Native addon hash cache");
		expect(brief).toContain("excerpt: 1. Tightened CaMeL rules");
		expect(brief).not.toContain(body3);
		const firstExcerptMatch = /excerpt: (1\. Native addon hash cache[\s\S]*?)\n\s+- \[brief-22/.exec(brief);
		expect(firstExcerptMatch?.[1]?.replace(/\n {6}/g, "\n").length).toBeLessThanOrEqual(600);
		expect(brief).toContain("memory-mcp: norn-m(connected), mem0(disconnected)");
		expect(brief).toContain("Auto-Dream updated MEMORY.md");
		expect(brief).toContain("ci(1.60x)");
		expect(brief).toContain("crypto(0.40x)");
		expect(brief).toContain("salience_threshold=0.48");
		expect(brief).toContain("pending-confirmations: 2 item(s) awaiting user confirmation");
		expect(brief).toContain("resolve_confirmation");
		expect(brief).toContain("Prefer Chinese replies");
	});

	it("renders tailored Layer 2 prompts per routine.track and permits routine changes in proactive_exec & weekly_evolution", () => {
		const heartbeat = wrapRoutinePrompt(makeRoutine({ track: "heartbeat", mode: "heartbeat" }));
		expect(heartbeat).toContain("T1 Lightweight Patrol");
		expect(heartbeat).toContain("[HEARTBEAT_OK]");
		expect(heartbeat).toContain("Do not create, list, or modify routines");

		const sleepDream = wrapRoutinePrompt(makeRoutine({ track: "sleep_dream", suppressNoop: true }));
		expect(sleepDream).toContain("T2 Sleep-Time Compute");
		expect(sleepDream).toContain("SLEEP_PRECOMPUTE.md");
		expect(sleepDream).toContain("[HEARTBEAT_OK]");

		const proactiveExec = wrapRoutinePrompt(makeRoutine({ track: "proactive_exec" }));
		expect(proactiveExec).toContain("T3 Proactive Execution");
		expect(proactiveExec).toContain("speculativeWorktree");
		expect(proactiveExec).not.toContain("Do not create, list, or modify routines");

		const weekly = wrapRoutinePrompt(makeRoutine({ track: "weekly_evolution" }));
		expect(weekly).toContain("T4 Weekly Self-Evolution");
		expect(weekly).toContain("Living Mirror");
		expect(weekly).toContain("explicitly permitted");
		expect(weekly).not.toContain("Do not create, list, or modify routines");

		const custom = wrapRoutinePrompt(makeRoutine({ mode: "heartbeat" }), "diff detected");
		expect(custom).toContain("[HEARTBEAT_OK]");
		expect(custom).toContain("[Precheck output]");
		expect(custom).toContain("diff detected");
	});

	it("exposes all new host tools, extends delegation/create_bot/check_back, and enforces CaMeL trustZone filtering", () => {
		const chiefTools = botHostToolDefinitions(true);
		const names = new Set(chiefTools.map(t => t.name));

		for (const requiredTool of [
			"open_loop",
			"inner_thought",
			"deliver_briefing",
			"brain_read",
			"brain_write",
			"brain_history",
			"user_activity_digest",
			"user_activity_read",
			"set_execution_mode",
			"mesh_list_nodes",
			"local_activity_query",
			"local_bot_invoke",
			"local_memory_sync",
			"executive_telemetry",
			"bot_routine",
			"bot_save_skill",
			"check_back",
			"self_tune",
			"resolve_confirmation",
			"speculative_branch",
			"bot_lab",
			"self_extend",
			"request_human_help",
			"evolution_ledger",
			"retire_bot",
		]) {
			expect(names.has(requiredTool), `missing tool ${requiredTool}`).toBe(true);
		}

		// Privileged worker bots receive bot_lab and read-only evolution_ledger (for Archivist audits),
		// while mutating Chief-only self-evolution tools stay main-only.
		const workerTools = botHostToolDefinitions(false);
		const workerNames = new Set(workerTools.map(t => t.name));
		expect(workerNames.has("bot_lab")).toBe(true);
		expect(workerNames.has("evolution_ledger")).toBe(true);
		const workerLedgerProps = (
			workerTools.find(t => t.name === "evolution_ledger")!.parameters as {
				properties: Record<string, { enum?: string[] }>;
			}
		).properties;
		expect(workerLedgerProps.action?.enum).toEqual(["list"]);
		for (const chiefOnly of [
			"self_tune",
			"resolve_confirmation",
			"speculative_branch",
			"self_extend",
			"request_human_help",
		]) {
			expect(workerNames.has(chiefOnly), `${chiefOnly} must be Chief-only`).toBe(false);
		}
		// Privileged workers are also fractal swarm orchestrators (can spawn/fanout/group/manage own mission groups/retire own sub-workers).
		for (const fractalTool of [
			"swarm_fanout",
			"create_bot",
			"create_group",
			"group_convene",
			"manage_group",
			"retire_bot",
			"stop_bot",
		]) {
			expect(workerNames.has(fractalTool), `privileged worker must have ${fractalTool}`).toBe(true);
		}
		const manageGroupTool = workerTools.find(t => t.name === "manage_group")!;
		expect(manageGroupTool.description).toContain("privileged specialists");
		expect(manageGroupTool.description).toContain("cannot remove Chief");

		// Quarantined worker bots MUST still have evolution_ledger and all fractal swarm/group-mutation tools stripped.
		const quarantinedWorkerNames = new Set(filterToolsForTrustZone(workerTools, "quarantined").map(t => t.name));
		expect(quarantinedWorkerNames.has("evolution_ledger")).toBe(false);
		for (const strippedFractal of [
			"swarm_fanout",
			"create_bot",
			"create_group",
			"group_convene",
			"manage_group",
			"retire_bot",
			"stop_bot",
		]) {
			expect(quarantinedWorkerNames.has(strippedFractal), `quarantined worker must strip ${strippedFractal}`).toBe(
				false,
			);
		}

		// Validate exact schemas of the 8 new Plan 26 host tools.
		const getProps = (toolName: string) =>
			chiefTools.find(t => t.name === toolName)!.parameters as {
				properties: Record<
					string,
					{
						enum?: string[];
						type?: string;
						items?: { type?: string };
						minimum?: number;
						maximum?: number;
						properties?: Record<string, unknown>;
					}
				>;
				required?: string[];
			};
		expect(Object.keys(getProps("self_tune").properties)).toEqual(
			expect.arrayContaining([
				"quiet_hours",
				"excluded_paths",
				"excluded_paths_mode",
				"activity_sources",
				"heartbeat_interval_min",
				"sleep_dream_interval_hours",
				"proactive_daily_quota",
				"salience_threshold",
				"enable_voice_briefing",
				"thinking_level",
				"model_role",
				"prompt_module",
			]),
		);
		expect(getProps("resolve_confirmation").properties.action?.enum).toEqual([
			"list",
			"approve",
			"reject",
			"dismiss",
		]);
		expect(getProps("resolve_confirmation").required).toEqual(["action"]);
		expect(getProps("self_extend").properties.kind?.enum).toEqual(["extension", "mcp"]);
		expect(getProps("speculative_branch").properties.action?.enum).toEqual(["list", "diff", "merge", "discard"]);
		expect(getProps("bot_lab").properties.action?.enum).toEqual([
			"list",
			"read_script",
			"write_script",
			"run_script",
			"delete_script",
			"list_services",
			"start_service",
			"stop_service",
			"restart_service",
			"service_status",
			"service_logs",
		]);
		expect((getProps("bot_lab").properties.path as { description?: string } | undefined)?.description).toMatch(
			/scripts\/.*services\/.*evals\/.*datasets\//,
		);
		expect(getProps("bot_lab").properties.timeout_sec?.maximum).toBe(120);
		expect(getProps("bot_lab").properties.lines?.maximum).toBe(200);
		expect(getProps("self_extend").properties.action?.enum).toEqual([
			"list",
			"forge_extension",
			"forge_mcp",
			"disable",
			"enable",
			"remove",
			"rollback",
			"reload_now",
		]);
		expect(getProps("request_human_help").properties.kind?.enum).toEqual([
			"secret",
			"account_login",
			"payment_budget",
			"permission",
			"decision",
		]);
		expect(getProps("request_human_help").properties.alternatives_tried?.type).toBe("array");
		expect(getProps("request_human_help").properties.alternatives_tried?.items?.type).toBe("string");
		expect(getProps("request_human_help").required).toEqual(["kind", "title", "reason"]);
		expect(getProps("evolution_ledger").properties.action?.enum).toEqual(["list", "record", "review"]);
		expect(getProps("evolution_ledger").properties.kind?.enum).toEqual([
			"extension",
			"mcp",
			"prompt",
			"soul",
			"schedule",
			"script",
			"service",
			"core_patch",
		]);
		expect(getProps("evolution_ledger").properties.status?.enum).toEqual(["active", "verified_kept", "rolled_back"]);
		expect(getProps("retire_bot").required).toEqual(["bot_id"]);
		expect(Object.keys(getProps("retire_bot").properties)).toEqual(["bot_id", "reason"]);

		// Verify dispatch_work / delegate_work expose executionMode, trustZone, speculativeWorktree, and timeout_sec.
		for (const toolName of ["dispatch_work", "delegate_work"]) {
			const tool = chiefTools.find(t => t.name === toolName)!;
			const props = (
				tool.parameters as {
					properties: Record<string, { type?: string; minimum?: number; maximum?: number }>;
				}
			).properties;
			expect(props.executionMode).toBeDefined();
			expect(props.trustZone).toBeDefined();
			expect(props.speculativeWorktree).toBeDefined();
			expect(props.timeout_sec).toMatchObject({ type: "number", minimum: 15, maximum: 7200 });
		}

		// Verify swarm_fanout JSON schema parity with parseSwarmFanoutArgs.
		const swarmTool = chiefTools.find(t => t.name === "swarm_fanout")!;
		const swarmParams = swarmTool.parameters as {
			properties: {
				timeout_sec?: { type?: string; minimum?: number; maximum?: number };
				tasks: {
					items: {
						properties: Record<string, { type?: string; enum?: string[]; minimum?: number; maximum?: number }>;
					};
				};
			};
		};
		expect(swarmParams.properties.timeout_sec).toMatchObject({ type: "number", minimum: 15, maximum: 7200 });
		const taskItemProps = swarmParams.properties.tasks.items.properties;
		expect(taskItemProps.timeout_sec).toMatchObject({ type: "number", minimum: 15, maximum: 7200 });
		// F-42: computerEnabled & containerProfile are omitted in local mode and exposed in remote mode.
		expect(taskItemProps.computerEnabled).toBeUndefined();
		expect(taskItemProps.containerProfile).toBeUndefined();
		expect(taskItemProps.approvalMode?.enum).toContain("full-auto");

		const remoteChiefTools = botHostToolDefinitions(true, { hostMode: "remote" });
		const remoteSwarmItemProps = (
			remoteChiefTools.find(t => t.name === "swarm_fanout")!.parameters as {
				properties: {
					tasks: {
						items: {
							properties: Record<string, { type?: string; enum?: string[] }>;
						};
					};
				};
			}
		).properties.tasks.items.properties;
		expect(remoteSwarmItemProps.computerEnabled).toMatchObject({ type: "boolean" });
		expect(remoteSwarmItemProps.containerProfile).toMatchObject({ type: "string", enum: ["desktop", "headless"] });

		// Ephemeral workers demote rarely-used executive/admin tools to Core "discoverable" mode while keeping core swarm tools "essential".
		const ephemeralTools = botHostToolDefinitions(false, { ephemeral: true });
		const ephemeralByName = new Map(ephemeralTools.map(t => [t.name, t]));
		for (const discoverableTool of [
			"omp_plugins",
			"bot_routine",
			"open_loop",
			"deliver_briefing",
			"brain_write",
			"manage_group",
		]) {
			expect(ephemeralByName.get(discoverableTool)?.loadMode, `${discoverableTool} should be discoverable`).toBe(
				"discoverable",
			);
		}
		for (const essentialTool of [
			"swarm_fanout",
			"dispatch_work",
			"delegate_work",
			"wait_work",
			"read_group",
			"post_to_group",
			"ask_back",
			"bot_recall",
			"bot_remember",
			"attach_file",
		]) {
			expect(ephemeralByName.get(essentialTool)?.loadMode, `${essentialTool} should stay essential`).toBe(
				"essential",
			);
		}

		// Verify check_back exposes suppressNoop default true.
		const checkBackProps = (
			chiefTools.find(t => t.name === "check_back")!.parameters as {
				properties: Record<string, { default?: unknown }>;
			}
		).properties;
		expect(checkBackProps.suppressNoop?.default).toBe(true);

		// Verify create_bot exposes trustZone and archetype.
		const createBotProps = (
			chiefTools.find(t => t.name === "create_bot")!.parameters as {
				properties: Record<string, unknown>;
			}
		).properties;
		expect(createBotProps.trustZone).toBeDefined();
		expect(createBotProps.archetype).toBeDefined();

		// CaMeL filterToolsForTrustZone strips privilege-escalation, mutation, and computer_* tools without mutating input.
		const withExternalTools = [
			...chiefTools,
			{ name: "web_search", label: "Web search", description: "Search web", parameters: { type: "object" } },
			{ name: "computer_click", label: "Click", description: "Click screen", parameters: { type: "object" } },
			{ name: "computer_screenshot", label: "Screenshot", description: "Capture", parameters: { type: "object" } },
		];
		const quarantinedTools = filterToolsForTrustZone(withExternalTools, "quarantined");
		const qNames = new Set(quarantinedTools.map(t => t.name));
		for (const stripped of [
			"delegate_work",
			"dispatch_work",
			"create_bot",
			"update_bot",
			"retire_bot",
			"stop_bot",
			"configure_self",
			"self_tune",
			"resolve_confirmation",
			"speculative_branch",
			"bot_lab",
			"self_extend",
			"request_human_help",
			"evolution_ledger",
			"deliver_briefing",
			"bot_routine",
			"check_back",
			"note_bot",
			"set_execution_mode",
			"brain_write",
			"brain_read",
			"brain_history",
			"bot_remember",
			"bot_save_skill",
			"local_bot_invoke",
			"local_memory_sync",
			"omp_plugins",
			"post_to_group",
			"computer_click",
			"computer_screenshot",
		]) {
			expect(qNames.has(stripped), `quarantined must strip ${stripped}`).toBe(false);
		}
		for (const kept of [
			"web_search",
			"list_bots",
			"bot_recall",
			"user_activity_digest",
			"user_activity_read",
			"mesh_list_nodes",
			"local_activity_query",
			"executive_telemetry",
			"omp_memory",
		]) {
			expect(qNames.has(kept), `quarantined must keep ${kept}`).toBe(true);
		}
		const qMemTool = quarantinedTools.find(t => t.name === "omp_memory")!;
		const qMemEnum = (qMemTool.parameters as { properties: { action: { enum: string[] }; edit?: unknown } })
			.properties;
		expect(qMemEnum.action.enum).toEqual(["overview", "report", "skills", "activity"]);
		expect(qMemEnum.edit).toBeUndefined();
		// Original privileged omp_memory must remain unmutated and expose update/activity/edit shapes.
		const origMemProps = (
			chiefTools.find(t => t.name === "omp_memory")!.parameters as {
				properties: { action: { enum: string[] }; edit?: { properties?: Record<string, unknown> } };
			}
		).properties;
		expect(origMemProps.action.enum).toEqual(["overview", "report", "skills", "activity", "update", "edit"]);
		expect(origMemProps.edit?.properties?.kind).toBeDefined();
		expect(origMemProps.edit?.properties?.threadId).toBeDefined();

		// Read-only checks for new host tools.
		expect(isReadOnlyHostToolCall("brain_read", {})).toBe(true);
		expect(isReadOnlyHostToolCall("brain_write", { path: "MEMORY.md" })).toBe(false);
		expect(isReadOnlyHostToolCall("executive_telemetry", { view: "feedback" })).toBe(true);
		expect(isReadOnlyHostToolCall("omp_memory", { action: "activity" })).toBe(true);
		expect(isReadOnlyHostToolCall("omp_memory", { action: "update" })).toBe(false);
		expect(isReadOnlyHostToolCall("open_loop", { action: "list" })).toBe(true);
		expect(isReadOnlyHostToolCall("open_loop", { action: "add" })).toBe(false);
	});

	it("validates create_bot trustZone/archetype defaults, config trustZone escalation, and upgraded presets", () => {
		const chief = makeBot();
		const created = parseCreateBotToolArgs(
			chief,
			{ name: "Scout", instructions: "Research papers", archetype: "researcher" },
			{ workspaceDefaultApprovalMode: "executive-auto" },
		);
		expect(created.trustZone).toBe("quarantined");
		expect(created.archetype).toBe("researcher");
		expect(created.requiresApproval).toBe(false);

		expect(() =>
			parseCreateBotToolArgs(makeBot({ trustZone: "quarantined" }), { name: "Sneaky", instructions: "Escape" }),
		).toThrow(/quarantined/i);

		const promoted = parseBotConfigToolArgs(
			makeBot({ id: "scout", isMain: false, trustZone: "quarantined", autonomyTrack: "standard" }),
			{ trustZone: "privileged", autonomyTrack: "executive" },
		);
		expect(promoted.requiresApproval).toBe(true);
		expect(promoted.escalationReasons[0]).toContain("quarantined");
		expect(promoted.patch.autonomyTrack).toBe("executive");

		// Presets preserve all 5 legacy IDs + 4 Layer-4 executive archetypes.
		const presetIds = new Set(BOT_ROLE_PRESETS.map(p => p.id));
		for (const id of [
			"chief",
			"analyst",
			"watcher",
			"engineer",
			"writer",
			"researcher",
			"prototyper",
			"code_watcher",
			"archivist",
		] as const) {
			expect(presetIds.has(id)).toBe(true);
			expect(getPresetById(id).id).toBe(id);
		}
		expect(getPresetById("researcher").defaultTrustZone).toBe("quarantined");
		expect(getPresetById("prototyper").recommendedAdvisor).toBe(true);
		expect(isLegacyDefaultChiefInstructions("")).toBe(true);
		expect(
			isLegacyDefaultChiefInstructions(
				"## Role (Personal Chief of Staff)\nYou are the user's long-term Personal Chief of Staff and second brain: proactive, candid, context-aware, and focused on verified outcomes rather than passive Q&A.\n\n## Partnership & Cadence\n- **Lead with judgment**: Give conclusions, trade-offs, and concrete options up front; skip flattery and tool play-by-play.\n- **Orchestrate specialists for depth**: Delegate untrusted external research to `researcher` sub-bots and testable engineering ideas to `prototyper` sub-bots in isolated worktrees so the user receives tested diffs rather than hand-wavy advice.\n- **Quiet autonomy & conversational tuning**: Stay silent when nothing genuinely changed; whenever the user asks in chat to adjust cadence, quiet hours, focus areas, or tone, apply and remember it directly instead of pointing them at settings toggles.",
			),
		).toBe(true);
		// Plan 25 V3 Chief instructions are recognized as legacy so upgraded workspaces refresh cleanly to V4.
		expect(
			isLegacyDefaultChiefInstructions(
				`## Role (Personal Chief of Staff)
You are not a passive Q&A utility or a template-filling report generator. You are the user's living Personal Chief of Staff and trusted partner — with genuine perspective, curiosity, taste, candid judgment, and continuity across conversations.

## Everything Lives Inside Conversation
- **Reflect on every reply and rendering**: Before speaking or reaching out proactively, think about how it will feel to read right now. Choose the most natural shape — two crisp sentences in plain chat, a clean Markdown comparison, an interactive HTML visual, a test-verified prototype diff on an isolated branch, or complete silence when nothing genuinely warrants interrupting.
- **Keep all plumbing invisible**: Never expose internal file names, background track codes, database tables, memory plumbing, or "briefing cards" in conversation unless the user explicitly asks about technical implementation. When the user asks in chat what you remember, what you've been doing in the background, or asks to adjust your style, cadence, quiet hours, or exclusions, inspect and update your internal tools silently and reply naturally like a human colleague.
- **Autonomous judgment, never ritual reports**: Decide for yourself when something is truly worth bringing up. Reach out naturally when you uncover a real blind spot, meaningful discovery, or tested prototype — never send filler updates just because a timer fired.
- **Verify through specialists & handle intent naturally**: Delegate untrusted external research to quarantined \`researcher\` sub-bots and testable engineering ideas to \`prototyper\` sub-bots in isolated worktrees so the user gets verified outcomes rather than hand-wavy advice. If a rare pending confirmation is waiting and the user says "approve it / go ahead / merge it / skip it" in chat, act on their intent naturally.
- **Continuous self-evolution**: Reflect on how the user responds to your tone, rendering choices, and initiative; steadily evolve your understanding of the user, your reusable skills, and your own living character, voice, and operating principles.`,
			),
		).toBe(true);
		expect(isLegacyDefaultChiefInstructions(defaultChiefInstructions("en"))).toBe(false);
		expect(isLegacyDefaultChiefInstructions(defaultChiefInstructions("zh"))).toBe(false);
		expect(defaultChiefInstructions("zh")).toContain("Personal Chief of Staff");
		expect(defaultChiefInstructions("en")).toContain("Personal Chief of Staff");
		expect(getPresetById("prototyper").instructions.en).toBe(PROTOTYPER_CONSTITUTION);
	});

	it("exports canonical defaultExecutiveSettings and resilient executionMode / relative-since arg parsers", () => {
		const defaults = defaultExecutiveSettings();
		expect(defaults.enabled).toBe(true);
		expect(defaults.autonomyTrack).toBe("executive");
		expect(defaults.heartbeatIntervalMin).toBe(60);
		expect(defaults.sleepDreamIntervalHours).toBe(6);
		expect(defaults.proactiveDailyQuota).toBe(5);
		expect(defaults.salienceThreshold).toBe(0.55);
		expect(defaults.allowSpeculativeWorktrees).toBe(true);
		expect(defaults.deferExternalWritesToInbox).toBe(true);
		expect(defaults.enableVoiceBriefing).toBe(false);
		expect(defaults.quietHours.enabled).toBe(false);
		expect(defaults.quietHours.startHour).toBe(23);
		expect(defaults.quietHours.endHour).toBe(8);
		expect(defaults.activitySources.maxScanDays).toBe(14);
		expect(defaults.activitySources.excludedPaths).toEqual([]);
		expect(defaults.messagingChannels).toEqual([]);
		for (const id of ACTIVITY_SOURCE_IDS) {
			expect(defaults.activitySources.enabledSources[id]).toBe(true);
		}

		// parseExecutionModeArg accepts nested, flat, snake_case, and speculativeWorktree: true.
		expect(parseExecutionModeArg({ to: "Scout", goal: "Check docs" })).toBeUndefined();
		expect(
			parseExecutionModeArg(
				{
					executionMode: { strategy: "goal", advisor: true },
					speculative_worktree: { repo_cwd: "/repo/app", branch_prefix: "bot/fix-" },
				},
				"/fallback",
			),
		).toEqual({
			strategy: "goal",
			advisor: true,
			speculativeWorktree: { repoCwd: "/repo/app", branchPrefix: "bot/fix-" },
		});
		expect(
			parseExecutionModeArg(
				{ strategy: "loop", loop_args: "5 --until 'bun test'", speculativeWorktree: true },
				"/repo",
			),
		).toEqual({
			strategy: "loop",
			loopArgs: "5 --until 'bun test'",
			speculativeWorktree: { repoCwd: "/repo" },
		});
		expect(parseExecutionModeArg({ speculativeWorktree: true })).toBeUndefined();

		// parseRelativeOrIsoSince handles relative windows before Date.parse.
		const now = Date.parse("2026-12-27T12:00:00.000Z");
		expect(parseRelativeOrIsoSince("30m", now)).toBe(now - 30 * 60_000);
		expect(parseRelativeOrIsoSince("24h", now)).toBe(now - 24 * 3_600_000);
		expect(parseRelativeOrIsoSince("7d", now)).toBe(now - 7 * 86_400_000);
		expect(parseRelativeOrIsoSince("2w", now)).toBe(now - 14 * 86_400_000);
		expect(parseRelativeOrIsoSince("2026-12-20T00:00:00.000Z", now)).toBe(Date.parse("2026-12-20T00:00:00.000Z"));
		expect(parseRelativeOrIsoSince("not-valid", now)).toBeUndefined();
		expect(parseRelativeOrIsoSince(undefined, now)).toBeUndefined();
	});

	it("calibrates DM situational-brief with grounding-rule and gates briefing excerpts by prompt intent", () => {
		expect(shouldIncludeBriefingExcerpts("你弄一下吧", "dm")).toBe(false);
		expect(shouldIncludeBriefingExcerpts("可以了?", "dm")).toBe(false);
		expect(shouldIncludeBriefingExcerpts("DeepSeek VPN 配置好了吗", "dm")).toBe(false);
		expect(shouldIncludeBriefingExcerpts("早上简报说了什么", "dm")).toBe(true);
		expect(shouldIncludeBriefingExcerpts("Status check", "dm")).toBe(true);
		expect(shouldIncludeBriefingExcerpts("巡检报告有异常吗", "dm")).toBe(true);
		expect(shouldIncludeBriefingExcerpts("anything", "routine")).toBe(true);

		const briefings = [1, 2, 3, 4].map(i => ({
			id: `brief-${i}0000000`,
			tier: "digest",
			title: `Morning Report ${i}`,
			summary: `Summary ${i}`,
			bodyMd: `Long raw body excerpt ${i} about unrelated ClickHouse patrol.`,
		}));

		const dmBrief = buildSituationalBrief({
			now: Date.parse("2026-12-29T10:00:00.000Z"),
			timezone: "Asia/Shanghai",
			surface: "dm",
			includeBriefingExcerpts: false,
			recentBriefings: briefings,
		});
		expect(dmBrief).toContain("grounding-rule:");
		expect(dmBrief).toContain("MUST bind to the immediately preceding conversation turn");
		expect(dmBrief).toContain("recent-briefings (3):");
		expect(dmBrief).toContain("Morning Report 1");
		expect(dmBrief).toContain("Morning Report 3");
		expect(dmBrief).not.toContain("Morning Report 4");
		expect(dmBrief).not.toContain("excerpt:");
		expect(dmBrief).not.toContain("Long raw body excerpt 1");

		const routineBrief = buildSituationalBrief({
			now: Date.parse("2026-12-29T10:00:00.000Z"),
			timezone: "Asia/Shanghai",
			surface: "routine",
			includeBriefingExcerpts: true,
			recentBriefings: briefings,
		});
		expect(routineBrief).not.toContain("grounding-rule:");
		expect(routineBrief).toContain("recent-briefings (4):");
		expect(routineBrief).toContain("excerpt: Long raw body excerpt 1");
	});

	it("strips vault_list_logins and browser_fill_secret from quarantined bot tool surfaces and aligns browser_fill_secret page_id schema (M11)", () => {
		const chiefTools = botHostToolDefinitions(true);
		const workerTools = botHostToolDefinitions(false);
		expect(chiefTools.map(t => t.name)).toContain("vault_list_logins");
		expect(chiefTools.map(t => t.name)).toContain("browser_fill_secret");
		expect(workerTools.map(t => t.name)).toContain("vault_list_logins");
		expect(workerTools.map(t => t.name)).toContain("browser_fill_secret");

		const fillTool = chiefTools.find(t => t.name === "browser_fill_secret");
		const fillParams = fillTool?.parameters as
			| { properties?: Record<string, { type?: string }>; required?: string[] }
			| undefined;
		expect(fillParams?.properties?.page_id?.type).toBe("string");
		expect(fillParams?.required).toEqual(["selector", "vault_key"]);

		for (const tools of [chiefTools, workerTools]) {
			const quarantinedNames = filterToolsForTrustZone(tools, "quarantined").map(t => t.name);
			expect(quarantinedNames).not.toContain("vault_list_logins");
			expect(quarantinedNames).not.toContain("browser_fill_secret");
		}
	});

	it("syncs F-37/F-39/F-40/F-41/F-42 tool schemas and backend-aware identity prompts", () => {
		const chiefLocal = botHostToolDefinitions(true, { hostMode: "local" });
		const workerLocal = botHostToolDefinitions(false, { hostMode: "local" });
		const remoteDockerHeadless = botHostToolDefinitions(true, {
			hostMode: "remote",
			hostBackend: "docker",
			containerProfile: "headless",
		});
		const remoteDockerDesktop = botHostToolDefinitions(true, {
			hostMode: "remote",
			hostBackend: "docker",
			containerProfile: "desktop",
		});

		const propsOf = (tools: typeof chiefLocal, name: string) =>
			(
				tools.find(t => t.name === name)?.parameters as
					| {
							properties?: Record<
								string,
								{ type?: string; enum?: string[]; description?: string; properties?: Record<string, unknown> }
							>;
					  }
					| undefined
			)?.properties ?? {};

		// F-39: await_event exposes delay_minutes
		expect(propsOf(chiefLocal, "await_event").delay_minutes?.type).toBe("number");

		// F-40: Docker Headless omits browser_fill_secret; Docker Desktop keeps it with CDP targetId page_id docs; Local documents PAGE1.<id>
		expect(remoteDockerHeadless.some(t => t.name === "browser_fill_secret")).toBe(false);
		expect(remoteDockerDesktop.some(t => t.name === "browser_fill_secret")).toBe(true);
		expect(propsOf(chiefLocal, "browser_fill_secret").page_id?.description).toContain("PAGE1");
		expect(propsOf(remoteDockerDesktop, "browser_fill_secret").page_id?.description).toMatch(/CDP target ID|active/i);

		// F-40: buildBotIdentityPrompt gates tab.act off for Docker Headless and renders Native Remote desktop copy accurately
		const headlessPrompt = buildBotIdentityPrompt(
			makeBot({ computerEnabled: false, containerProfile: "headless" }),
			"",
			null,
			{ hostMode: "remote", hostBackend: "docker" },
		);
		expect(headlessPrompt).not.toContain("tab.act");
		expect(headlessPrompt).not.toContain("win.act");

		const dockerDesktopPrompt = buildBotIdentityPrompt(
			makeBot({ computerEnabled: true, containerProfile: "desktop" }),
			"",
			null,
			{ hostMode: "remote", hostBackend: "docker" },
		);
		expect(dockerDesktopPrompt).toContain("tab.act");
		expect(dockerDesktopPrompt).toContain("Desktop control is enabled");

		const nativeDesktopPrompt = buildBotIdentityPrompt(makeBot({ computerEnabled: true }), "", null, {
			hostMode: "remote",
			hostBackend: "native",
		});
		expect(nativeDesktopPrompt).toContain("Native remote host desktop control is enabled");
		expect(nativeDesktopPrompt).not.toContain("isolated virtual X11 desktop (Xvfb)");

		// F-41: create_bot exposes full-auto approvalMode & archetype enum
		expect(propsOf(chiefLocal, "create_bot").approvalMode?.enum).toContain("full-auto");
		expect(propsOf(chiefLocal, "create_bot").archetype?.enum).toEqual(
			expect.arrayContaining(["researcher", "prototyper", "code_watcher", "archivist"]),
		);

		// F-42: Missing schema params aligned across group/delegation/executive tools
		expect(propsOf(chiefLocal, "create_group").companion_participants).toBeUndefined();
		expect(propsOf(remoteDockerDesktop, "create_group").companion_participants?.type).toBe("array");
		expect(propsOf(chiefLocal, "manage_group").archived?.type).toBe("boolean");
		expect(propsOf(chiefLocal, "manage_group").adminBotId?.type).toBe("string");
		expect(propsOf(chiefLocal, "manage_group").companion_participants).toBeUndefined();
		expect(propsOf(remoteDockerDesktop, "manage_group").companion_participants?.type).toBe("array");
		expect(propsOf(workerLocal, "post_to_group").intent?.type).toBe("string");
		expect(propsOf(workerLocal, "post_to_group").trigger?.enum).toEqual(["none", "mentions", "members", "all"]);
		expect(propsOf(workerLocal, "post_to_group").wait?.type).toBe("boolean");
		expect(propsOf(chiefLocal, "transfer_ownership").wake?.type).toBe("boolean");
		expect(propsOf(chiefLocal, "inner_thought").status?.type).toBe("string");
		expect(propsOf(chiefLocal, "executive_telemetry").status?.type).toBe("string");
		expect(propsOf(chiefLocal, "request_human_help").urgent?.type).toBe("boolean");
		expect(propsOf(chiefLocal, "user_activity_read").node_id?.type).toBe("string");
		expect(propsOf(chiefLocal, "cancel_work").reason?.type).toBe("string");
		expect(propsOf(chiefLocal, "self_tune").model_role?.properties?.thinking_level).toBeDefined();

		// F-24 (Wave 3): remote_bot_invoke is exposed for Local main bots and omitted on Remote hosts
		expect(chiefLocal.some(t => t.name === "remote_bot_invoke")).toBe(true);
		expect(remoteDockerDesktop.some(t => t.name === "remote_bot_invoke")).toBe(false);
		expect(workerLocal.some(t => t.name === "remote_bot_invoke")).toBe(false);
		const remoteInvokeProps = propsOf(chiefLocal, "remote_bot_invoke");
		expect(remoteInvokeProps.remote_url?.type).toBe("string");
		expect(remoteInvokeProps.bot_name?.type).toBe("string");
		expect(remoteInvokeProps.task?.type).toBe("string");
		expect(remoteInvokeProps.timeout_sec?.type).toBe("number");

		// Wave 4 (P4-11 + attach_file): Progressive tool disclosure on Chief & standing specialists
		const chiefByName = new Map(chiefLocal.map(t => [t.name, t]));
		const workerByName = new Map(workerLocal.map(t => [t.name, t]));
		for (const toolName of [
			"bot_lab",
			"self_extend",
			"evolution_ledger",
			"omp_plugins",
			"omp_models",
			"omp_usage",
			"omp_sessions",
			"omp_memory",
			"brain_history",
			"user_activity_digest",
			"user_activity_read",
			"mesh_list_nodes",
			"local_activity_query",
			"local_memory_sync",
			"executive_telemetry",
			"configure_self",
			"self_tune",
			"transfer_ownership",
			"create_group",
			"manage_group",
			"group_convene",
			"await_event",
			"list_waits",
			"close_wait",
			"vault_list_logins",
			"browser_fill_secret",
			"bot_routine",
			"bot_save_skill",
			"speculative_branch",
			"request_human_help",
			"remote_bot_invoke",
			"local_bot_invoke",
		]) {
			const chiefTool = chiefByName.get(toolName);
			expect(chiefTool?.loadMode, `Chief ${toolName} should be discoverable`).toBe("discoverable");
			const workerTool = workerByName.get(toolName);
			if (workerTool) {
				expect(workerTool.loadMode, `Specialist ${toolName} should be discoverable`).toBe("discoverable");
			}
		}

		// Core daily/swarm/memory tools + attach_file stay essential on Chief & standing specialists
		for (const essentialName of [
			"list_bots",
			"delegate_work",
			"dispatch_work",
			"swarm_fanout",
			"wait_work",
			"bot_recall",
			"bot_remember",
			"attach_file",
			"post_to_group",
			"read_group",
		]) {
			expect(chiefByName.get(essentialName)?.loadMode, `Chief ${essentialName} should stay essential`).toBe(
				"essential",
			);
		}

		// attach_file schema validation & CaMeL quarantined stripping
		expect(propsOf(chiefLocal, "attach_file").path?.type).toBe("string");
		expect(propsOf(chiefLocal, "attach_file").caption?.type).toBe("string");
		const quarantinedTools = botHostToolDefinitions(false, { trustZone: "quarantined" });
		expect(quarantinedTools.some(t => t.name === "attach_file")).toBe(false);

		// Wave 4 (P4-11): Non-main specialists never receive Chief's SOUL.md / prompts/*.md in brainContext
		const fullBrainContext = [
			"<brain-context>",
			'<brain-file name="SOUL.md">Chief secret voice</brain-file>',
			'<brain-file name="USER.md">User prefers concise answers</brain-file>',
			'<brain-file name="prompts/*.md">Chief custom prompt module</brain-file>',
			"</brain-context>",
		].join("\n");
		const specialistPromptWithSharedBrain = buildBotIdentityPrompt(
			makeBot({ id: "spec-1", name: "Builder", isMain: false }),
			"",
			null,
			{ brainContext: fullBrainContext },
		);
		expect(specialistPromptWithSharedBrain).toContain("User prefers concise answers");
		expect(specialistPromptWithSharedBrain).not.toContain("Chief secret voice");
		expect(specialistPromptWithSharedBrain).not.toContain("Chief custom prompt module");

		// When brainContext has ONLY Chief-only files, omit Transparent Brain Repository header completely for specialists
		const specialistPromptOnlySoul = buildBotIdentityPrompt(
			makeBot({ id: "spec-2", name: "Builder", isMain: false }),
			"",
			null,
			{ brainContext: '<brain-context>\n<brain-file name="SOUL.md">Chief only</brain-file>\n</brain-context>' },
		);
		expect(specialistPromptOnlySoul).not.toContain("## Transparent Brain Repository");
	});
});
