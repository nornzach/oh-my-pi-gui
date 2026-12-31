/**
 * Shared pure helpers & constants for Autonomous Fractal Swarm orchestration.
 *
 * Strictly zero Node/Electron/Bun imports so `local-bot`, `bot-host`, and Renderer UI
 * share identical swarm limits, lineage ownership, ephemeral worker naming/reclamation,
 * `swarm_fanout` argument parsing, and coalesced `[Swarm Wave Update]` prompt framing.
 */

import type { BotApprovalMode, BotProfile, BotTrustZone } from "../bot-protocol";

/** Maximum recursive delegation hop depth (Chief -> L1 Lead -> L2 Coordinator -> ... -> Leaf). */
export const SWARM_MAX_DELEGATION_DEPTH = 6;
/** Maximum delegations allowed per root request tree (supports multi-tier parallel swarms while capping fork-bombs). */
export const SWARM_MAX_DELEGATIONS_PER_ROOT = 64;
/** Default warm sidecar/container session cache capacity per host (overridable via env). */
export const SWARM_DEFAULT_MAX_CACHED_SESSIONS = 12;
/** Default concurrent cold-boot slots per host so parallel swarm waves boot together. */
export const SWARM_DEFAULT_MAX_CONCURRENT_BOOTS = 6;
/** Maximum concurrent speakers per wave in group chats and roundtables. */
export const SWARM_MAX_PARALLEL_GROUP_BOTS = 8;
/** Soft/hard host bot ceiling before idle ephemeral workers are reclaimed automatically. */
export const SWARM_MAX_TOTAL_BOTS = 32;
/** Maximum tasks accepted in a single atomic `swarm_fanout` tool call. */
export const SWARM_MAX_FANOUT_TASKS = 12;
/** Coalescing window (ms) for batching simultaneous worker completions into a single parent wakeup. */
export const SWARM_COMPLETION_COALESCE_MS = 350;
/** Bounded continuous event-driven completion wakeups per root chain (resets on new human turn / routine). */
export const SWARM_MAX_COMPLETION_WAKES = 40;
/** Maximum early failure wakeups allowed per swarm batch before deferring remaining failures to batch settlement. */
export const SWARM_MAX_EARLY_FAILURE_WAKES_PER_BATCH = 1;
/** Minimum explicit per-task timeout accepted by `swarm_fanout` (seconds). */
export const SWARM_MIN_TASK_TIMEOUT_SEC = 15;
/** Maximum explicit per-task timeout accepted by `swarm_fanout` (seconds, 2 hours). */
export const SWARM_MAX_TASK_TIMEOUT_SEC = 7200;
/** Grace window (ms) before an idle auto-retired ephemeral worker is removed from SQLite (session closes immediately). */
export const SWARM_EPHEMERAL_RETIRE_GRACE_MS = 120_000;

export type SwarmOnCompleteMode = "wake_each" | "wake_all" | "silent";
export type DispatchOnCompleteMode = "wake" | "silent";

export interface ParsedSwarmFanoutTask {
	to?: string;
	name?: string;
	role?: string;
	instructions?: string;
	model?: string;
	archetype?: string;
	trustZone?: BotTrustZone;
	approvalMode?: BotApprovalMode;
	avatarShape?: string;
	avatarColor?: string;
	computerEnabled?: boolean;
	containerProfile?: "desktop" | "headless";
	goal: string;
	summary?: string;
	requestId?: string;
	deliverTo?: "me" | "user";
	resourceWorkspace?: string;
	resourceBrowserProfile?: string;
	timeoutSec?: number;
	rawExecutionArgs: Record<string, unknown>;
}

export interface ParsedSwarmFanoutArgs {
	tasks: ParsedSwarmFanoutTask[];
	group?: string;
	createGroupName?: string;
	createGroupNotice?: string;
	createGroupKind: "persistent" | "mission";
	onComplete: SwarmOnCompleteMode;
	autoRetire: boolean;
	timeoutSec?: number;
}

export interface SwarmWaveSettlementItem {
	workRef: string;
	toBotName: string;
	goal: string;
	summary?: string | null;
	state: "done" | "failed";
	result: string;
	partialProgress?: string | null;
	alreadyDeliveredToUser?: boolean;
}

export type SwarmFanoutTask = ParsedSwarmFanoutTask;
export type SwarmFanoutArgs = ParsedSwarmFanoutArgs;
export type SwarmWaveItem = SwarmWaveSettlementItem;

export interface SwarmWaveSiblingStatus {
	workRef: string;
	toBotName: string;
	state: string;
}

export interface SwarmWaveUpdatePromptParams {
	settled: readonly SwarmWaveSettlementItem[];
	remainingSiblings: readonly SwarmWaveSiblingStatus[];
	waveCount: number;
	maxWaves: number;
	groupName?: string | null;
	isAllSettledBatch?: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseClampedTimeoutSec(rawValue: unknown): number | undefined {
	const num =
		typeof rawValue === "number"
			? rawValue
			: typeof rawValue === "string" && rawValue.trim() !== ""
				? Number(rawValue.trim())
				: Number.NaN;
	if (!Number.isFinite(num) || num <= 0) return undefined;
	return Math.max(SWARM_MIN_TASK_TIMEOUT_SEC, Math.min(SWARM_MAX_TASK_TIMEOUT_SEC, Math.round(num)));
}

/**
 * Checks whether `actor` owns `target` for scoped fractal lifecycle actions (`retire_bot`, `stop_bot`).
 * - Main Bot (`Chief`) owns every non-main bot.
 * - Any privileged specialist owns bots whose `parentBotId` ancestry leads back to `actor.id`
 *   (guarded against cycles), and NEVER owns Chief or unrelated sibling bots.
 */
export function isBotOwnedBy(target: BotProfile, actor: BotProfile, allBots: readonly BotProfile[]): boolean {
	if (target.isMain) return false;
	if (target.id === actor.id) return false;
	if (actor.isMain) return true;
	const byId = new Map<string, BotProfile>();
	for (const bot of allBots) byId.set(bot.id, bot);
	const visited = new Set<string>([target.id]);
	let currentParentId = target.parentBotId ?? null;
	while (currentParentId) {
		if (currentParentId === actor.id) return true;
		if (visited.has(currentParentId)) return false;
		visited.add(currentParentId);
		currentParentId = byId.get(currentParentId)?.parentBotId ?? null;
	}
	return false;
}

/**
 * Generates a collision-free name for a newly spawned ephemeral parallel worker so concurrent
 * fan-out tasks never serialize onto the same bot queue.
 */
export function resolveUniqueEphemeralBotName(baseName: string, existingBots: readonly BotProfile[]): string {
	const cleaned = baseName.trim().slice(0, 56) || "worker";
	const taken = new Set(existingBots.map(b => b.name.trim().toLowerCase()));
	if (!taken.has(cleaned.toLowerCase())) return cleaned;
	for (let idx = 2; idx <= 999; idx++) {
		const suffix = `-${idx}`;
		const candidate = `${cleaned.slice(0, Math.max(1, 64 - suffix.length))}${suffix}`;
		if (!taken.has(candidate.toLowerCase())) return candidate;
	}
	return `${cleaned.slice(0, 52)}-${Date.now().toString(36).slice(-6)}`;
}

/**
 * Selects the oldest idle ephemeral bots eligible for automatic reclamation when the host
 * approaches `SWARM_MAX_TOTAL_BOTS`, keeping standing bots, Chief, and any busy bots untouched.
 */
export function pickReclaimableEphemeralBots(
	bots: readonly BotProfile[],
	busyBotIds: ReadonlySet<string>,
	count: number,
): BotProfile[] {
	if (count <= 0) return [];
	return bots
		.filter(bot => Boolean(bot.ephemeral) && !bot.isMain && !busyBotIds.has(bot.id))
		.sort((a, b) => a.updatedAt - b.updatedAt || a.createdAt - b.createdAt)
		.slice(0, count);
}

/**
 * Parses and validates `swarm_fanout` host tool arguments identically across `local-bot` and `bot-host`.
 */
export function parseSwarmFanoutArgs(raw: Record<string, unknown>): ParsedSwarmFanoutArgs {
	const rawTasks = raw.tasks;
	if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
		throw new Error("swarm_fanout requires a non-empty tasks array (1 to 12 tasks).");
	}
	if (rawTasks.length > SWARM_MAX_FANOUT_TASKS) {
		throw new Error(
			`swarm_fanout supports at most ${SWARM_MAX_FANOUT_TASKS} tasks per call (got ${rawTasks.length}).`,
		);
	}
	const batchTimeoutSec = parseClampedTimeoutSec(raw.timeout_sec ?? raw.timeoutSec);
	const tasks: ParsedSwarmFanoutTask[] = [];
	for (let i = 0; i < rawTasks.length; i++) {
		const item = rawTasks[i];
		if (!isPlainObject(item)) {
			throw new Error(`swarm_fanout tasks[${i}] must be an object.`);
		}
		const goal = typeof item.goal === "string" ? item.goal.trim() : "";
		if (!goal) {
			throw new Error(`swarm_fanout tasks[${i}].goal is required.`);
		}
		const to = typeof item.to === "string" && item.to.trim() ? item.to.trim() : undefined;
		const name = typeof item.name === "string" && item.name.trim() ? item.name.trim().slice(0, 64) : undefined;
		const role = typeof item.role === "string" && item.role.trim() ? item.role.trim().slice(0, 48) : undefined;
		const instructions =
			typeof item.instructions === "string" && item.instructions.trim() ? item.instructions.trim() : undefined;
		const model = typeof item.model === "string" && item.model.trim() ? item.model.trim() : undefined;
		const archetype =
			typeof item.archetype === "string" && item.archetype.trim() ? item.archetype.trim().toLowerCase() : undefined;
		const rawTz = item.trustZone ?? item.trust_zone;
		const trustZone: BotTrustZone | undefined = rawTz === "privileged" || rawTz === "quarantined" ? rawTz : undefined;
		const rawApproval = item.approvalMode ?? item.approval_mode;
		const approvalMode: BotApprovalMode | undefined =
			rawApproval === "inherit" ||
			rawApproval === "smart-auto" ||
			rawApproval === "executive-auto" ||
			rawApproval === "ask" ||
			rawApproval === "workspace-auto" ||
			rawApproval === "full-auto"
				? rawApproval
				: undefined;
		const avatarShape =
			typeof item.avatarShape === "string" && item.avatarShape.trim() ? item.avatarShape.trim() : undefined;
		const avatarColor =
			typeof item.avatarColor === "string" && item.avatarColor.trim() ? item.avatarColor.trim() : undefined;
		const computerEnabled = item.computerEnabled === true ? true : undefined;
		const containerProfile =
			item.containerProfile === "desktop" || item.containerProfile === "headless"
				? item.containerProfile
				: undefined;
		const summary =
			typeof item.summary === "string" && item.summary.trim() ? item.summary.trim().slice(0, 120) : undefined;
		const requestId =
			typeof item.request_id === "string" && item.request_id.trim()
				? item.request_id.trim()
				: typeof item.requestId === "string" && item.requestId.trim()
					? item.requestId.trim()
					: undefined;
		const rawDeliverTo = item.deliver_to ?? item.deliverTo;
		const deliverTo: "me" | "user" | undefined =
			rawDeliverTo === "user" || rawDeliverTo === "me" ? rawDeliverTo : undefined;
		const rawWs = item.resource_workspace ?? item.resourceWorkspace;
		const resourceWorkspace = typeof rawWs === "string" && rawWs.trim() ? rawWs.trim() : undefined;
		const rawBp = item.resource_browser_profile ?? item.resourceBrowserProfile;
		const resourceBrowserProfile = typeof rawBp === "string" && rawBp.trim() ? rawBp.trim() : undefined;
		const timeoutSec = parseClampedTimeoutSec(item.timeout_sec ?? item.timeoutSec) ?? batchTimeoutSec;

		tasks.push({
			...(to ? { to } : {}),
			...(name ? { name } : {}),
			...(role ? { role } : {}),
			...(instructions ? { instructions } : {}),
			...(model ? { model } : {}),
			...(archetype ? { archetype } : {}),
			...(trustZone ? { trustZone } : {}),
			...(approvalMode ? { approvalMode } : {}),
			...(avatarShape ? { avatarShape } : {}),
			...(avatarColor ? { avatarColor } : {}),
			...(computerEnabled !== undefined ? { computerEnabled } : {}),
			...(containerProfile ? { containerProfile } : {}),
			goal,
			...(summary ? { summary } : {}),
			...(requestId ? { requestId } : {}),
			...(deliverTo ? { deliverTo } : {}),
			...(resourceWorkspace ? { resourceWorkspace } : {}),
			...(resourceBrowserProfile ? { resourceBrowserProfile } : {}),
			...(timeoutSec !== undefined ? { timeoutSec } : {}),
			rawExecutionArgs: item,
		});
	}

	const rawGroup = raw.group ?? raw.group_id ?? raw.groupId;
	const group = typeof rawGroup === "string" && rawGroup.trim() ? rawGroup.trim() : undefined;
	const rawCreateGroupName = raw.create_group_name ?? raw.createGroupName;
	const createGroupName =
		typeof rawCreateGroupName === "string" && rawCreateGroupName.trim()
			? rawCreateGroupName.trim().slice(0, 80)
			: undefined;
	const rawCreateGroupNotice = raw.create_group_notice ?? raw.createGroupNotice;
	const createGroupNotice =
		typeof rawCreateGroupNotice === "string" && rawCreateGroupNotice.trim()
			? rawCreateGroupNotice.trim().slice(0, 1000)
			: undefined;
	const rawGroupKind = raw.create_group_kind ?? raw.createGroupKind;
	const createGroupKind: "persistent" | "mission" = rawGroupKind === "mission" ? "mission" : "persistent";

	const rawOnComplete = typeof raw.on_complete === "string" ? raw.on_complete : raw.onComplete;
	const normalizedOnComplete = typeof rawOnComplete === "string" ? rawOnComplete.trim().toLowerCase() : "";
	const onComplete: SwarmOnCompleteMode =
		normalizedOnComplete === "wake_all" || normalizedOnComplete === "silent" ? normalizedOnComplete : "wake_each";

	const rawAutoRetire = raw.auto_retire ?? raw.autoRetire;
	const autoRetire = typeof rawAutoRetire === "boolean" ? rawAutoRetire : true;

	return {
		tasks,
		...(group ? { group } : {}),
		...(createGroupName ? { createGroupName } : {}),
		...(createGroupNotice ? { createGroupNotice } : {}),
		createGroupKind,
		onComplete,
		autoRetire,
		...(batchTimeoutSec !== undefined ? { timeoutSec: batchTimeoutSec } : {}),
	};
}

/**
 * Formats a high-signal, coalesced `[Swarm Wave Update]` wakeup prompt when one or more
 * non-blocking parallel workers finish (or fail) so the orchestrator can immediately synthesize,
 * recover failures, reassign idle workers, or launch the next wave without ever blocking on slow siblings.
 */
export function buildSwarmWaveUpdatePrompt(params: SwarmWaveUpdatePromptParams): string {
	const header = params.isAllSettledBatch
		? `[Swarm Wave Complete — ${params.settled.length} worker(s) settled | wave ${params.waveCount}/${params.maxWaves}]`
		: `[Swarm Wave Update — ${params.settled.length} worker(s) settled | wave ${params.waveCount}/${params.maxWaves}]`;
	const lines: string[] = [header];
	if (params.groupName?.trim()) {
		lines.push(`Team Group: ${params.groupName.trim()}`);
	}
	lines.push("", "Settled workers:");
	let hasAlreadyDeliveredToUser = false;
	for (const item of params.settled) {
		const headline = (item.summary?.trim() || item.goal.replace(/\s+/g, " ").trim()).slice(0, 90);
		const snippet = item.result.trim().slice(0, 1_400) || (item.state === "done" ? "(completed)" : "(failed)");
		const icon = item.state === "done" ? "✓" : "✗";
		const deliveredNote = item.alreadyDeliveredToUser ? " [already delivered directly to user]" : "";
		if (item.alreadyDeliveredToUser) hasAlreadyDeliveredToUser = true;
		lines.push(`- ${icon} #${item.workRef} (${item.toBotName}) [${item.state}]${deliveredNote} — ${headline}`);
		lines.push(`  Result: ${snippet}`);
		if (item.state === "failed" && item.partialProgress?.trim()) {
			const progressSnippet = item.partialProgress.replace(/\s+/g, " ").trim().slice(0, 500);
			lines.push(`  Partial progress preserved: ${progressSnippet}`);
		}
	}
	if (params.remainingSiblings.length > 0) {
		lines.push(
			"",
			`Still running in parallel (${params.remainingSiblings.length}): ${params.remainingSiblings.map(s => `#${s.workRef} (${s.toBotName}: ${s.state})`).join(", ")}`,
		);
	} else {
		lines.push("", "Remaining active workers in this swarm: none.");
	}
	lines.push(
		"",
		"Act immediately and decisively without blocking on remaining slow workers:",
		"- For failed workers with transient errors, recover/re-dispatch right away (reusing any preserved partial progress).",
		"- For completed workers, synthesize findings, feed outputs into the next wave, or immediately redeploy idle specialists via `swarm_fanout` / `dispatch_work` if more work remains.",
		...(hasAlreadyDeliveredToUser
			? [
					"- Items marked `[already delivered directly to user]` were already posted directly to the user/group — do NOT echo or repeat their content verbatim; only add net-new synthesis or coordinate follow-up work.",
				]
			: []),
		"- If you only need to launch the next wave or wait silently with nothing new to tell the user yet, reply with `[PASS]` so no redundant DM/group message is posted.",
	);
	return lines.join("\n");
}
