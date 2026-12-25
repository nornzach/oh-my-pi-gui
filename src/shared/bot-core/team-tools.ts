import type {
	BotActMode,
	BotApprovalMode,
	BotGlobalApprovalPolicy,
	BotGroup,
	BotProfile,
	BotRoutine,
	UpdateBotInput,
} from "../bot-protocol";
import { DEFAULT_GLOBAL_APPROVAL_POLICY, isReadOnlyPluginToolArgs, resolveEffectiveApprovalMode } from "../bot-risk";
import type { HostToolDefinition } from "../rpc-types";
import { BOT_ROUTINE_HOST_TOOL } from "./routine-tool";
import { BOT_SAVE_SKILL_HOST_TOOL } from "./skill-tool";

export type BotRuntimeMode = "local" | "remote";

export const BOT_AVATAR_SHAPE_IDS = [
	"squircle",
	"shield",
	"star",
	"cloud",
	"rocket",
	"brain",
	"cat",
	"ghost",
	"mug",
	"lightbulb",
	"sprout",
	"chat",
	"controller",
] as const;

const AVATAR_SHAPE_SET = new Set<string>(BOT_AVATAR_SHAPE_IDS);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_BOT_INSTRUCTIONS_CHARS = 32_768;
const MAX_BOT_MODEL_CHARS = 160;
const APPROVAL_POLICY_RANK: Record<BotGlobalApprovalPolicy, number> = {
	ask: 0,
	"smart-auto": 1,
	"full-auto": 2,
};

export function validateAvatarShape(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new Error("avatarShape must be a string.");
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return undefined;
	if (!AVATAR_SHAPE_SET.has(trimmed)) {
		throw new Error(`Unsupported avatarShape "${trimmed}". Supported: ${BOT_AVATAR_SHAPE_IDS.join(", ")}.`);
	}
	return trimmed;
}

export function validateAvatarColor(raw: unknown): string | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== "string") throw new Error("avatarColor must be a #RRGGBB hex string.");
	const trimmed = raw.trim();
	if (!trimmed) return undefined;
	if (!HEX_COLOR_RE.test(trimmed)) {
		throw new Error(`Invalid avatarColor "${trimmed}". Expected #RRGGBB hex color.`);
	}
	return trimmed;
}

export { isReadOnlyMemoryApproval, isReadOnlyPluginsApproval } from "../bot-risk";

/**
 * Shared read-only check for multi-action host tools during human Takeover mode so
 * `local-bot` and `bot-host` enforce identical read-only exemptions matching handler semantics.
 */
export function isReadOnlyHostToolCall(toolName: string, args: Record<string, unknown>): boolean {
	if (toolName === "bot_routine") return args.action === "list";
	if (toolName === "omp_plugins") {
		return isReadOnlyPluginToolArgs(args, { allowMissingAction: true });
	}
	if (toolName === "omp_memory") {
		return (
			args.action === undefined || args.action === "overview" || args.action === "report" || args.action === "skills"
		);
	}
	return false;
}

export interface ParsedCreateBotToolArgs {
	name: string;
	role?: string;
	instructions: string;
	model: string;
	avatarShape?: string;
	avatarColor?: string;
	approvalMode: BotApprovalMode;
	computerEnabled: boolean;
	containerProfile: "desktop" | "headless";
	requiresApproval: boolean;
	escalationReasons: string[];
}

/**
 * Shared validator & privilege-escalation guard for `create_bot` across `local-bot` and `bot-host`.
 * Prevents Chief from bypassing `configure_self` approval gates by spawning a higher-privilege
 * child bot (e.g., via `approvalMode: "inherit"` under a `full-auto` workspace default, or
 * enabling native desktop control).
 */
export function parseCreateBotToolArgs(
	actor: BotProfile,
	args: Record<string, unknown>,
	options?: {
		hostMode?: BotRuntimeMode;
		workspaceDefaultApprovalMode?: BotGlobalApprovalPolicy;
		requireInstructions?: boolean;
	},
): ParsedCreateBotToolArgs {
	const hostMode = options?.hostMode ?? "local";
	const workspaceDefault: BotGlobalApprovalPolicy =
		options?.workspaceDefaultApprovalMode ?? DEFAULT_GLOBAL_APPROVAL_POLICY;
	const name = typeof args.name === "string" ? args.name.trim() : "";
	if (!name) throw new Error("Bot name is required.");
	if (name.length > 64) throw new Error("Bot name exceeds the maximum length (64 characters).");

	const instructions = typeof args.instructions === "string" ? args.instructions.trim() : "";
	if (options?.requireInstructions && !instructions) {
		throw new Error("name and instructions are required.");
	}
	if (instructions.length > 32_768) {
		throw new Error("instructions exceeds the maximum length (32,768 characters).");
	}

	const role = typeof args.role === "string" ? args.role.trim().slice(0, 48) : undefined;

	let model = actor.model;
	if (args.model !== undefined) {
		if (typeof args.model !== "string") throw new Error("model must be a string.");
		const trimmedModel = args.model.trim();
		if (trimmedModel.length > 160 || /[\r\n]/.test(trimmedModel)) {
			throw new Error("model must be a single-line identifier up to 160 characters.");
		}
		model = trimmedModel;
	}

	const actorEffective = resolveEffectiveApprovalMode(actor.approvalMode, workspaceDefault);
	const actorHasExplicitFullAuto = actor.approvalMode === "full-auto";
	if (args.approvalMode === "full-auto" && actorEffective !== "full-auto") {
		throw new Error("Bots cannot assign full-auto approval mode; ask the user to change it in Settings.");
	}
	const approvalMode: BotApprovalMode =
		args.approvalMode === "inherit" ||
		args.approvalMode === "smart-auto" ||
		args.approvalMode === "ask" ||
		args.approvalMode === "workspace-auto" ||
		(args.approvalMode === "full-auto" && actorEffective === "full-auto")
			? args.approvalMode
			: "inherit";

	const computerEnabled = hostMode === "remote" && args.computerEnabled === true;
	const containerProfile: "desktop" | "headless" =
		args.containerProfile === "desktop" || args.containerProfile === "headless"
			? args.containerProfile
			: computerEnabled
				? "desktop"
				: "headless";
	if (hostMode === "remote" && computerEnabled && containerProfile === "headless") {
		throw new Error(
			"Cannot enable desktop computer control on a headless container bot; use containerProfile: 'desktop'.",
		);
	}

	const avatarShape = validateAvatarShape(args.avatarShape);
	const avatarColor = validateAvatarColor(args.avatarColor);

	const escalationReasons: string[] = [];
	const childEffective = resolveEffectiveApprovalMode(approvalMode, workspaceDefault);
	if (APPROVAL_POLICY_RANK[childEffective] > APPROVAL_POLICY_RANK[actorEffective]) {
		escalationReasons.push(`Create bot with elevated approval policy (${actorEffective} → ${childEffective})`);
	}
	// An inherited `full-auto` actor must not permanently pin a child to explicit
	// `full-auto` without user approval (it would survive lowering workspace default).
	if (approvalMode === "full-auto" && !actorHasExplicitFullAuto) {
		escalationReasons.push("Pin child bot to explicit full-auto approval policy");
	}
	// Desktop control requires approval unless the actor itself already holds both
	// full-auto and desktop control (prevents a non-desktop Chief bypassing configure_self).
	if (computerEnabled && !(actorEffective === "full-auto" && actor.computerEnabled === true)) {
		escalationReasons.push("Enable native desktop control on new bot");
	}

	return {
		name,
		role,
		instructions,
		model,
		avatarShape,
		avatarColor,
		approvalMode,
		computerEnabled,
		containerProfile,
		requiresApproval: escalationReasons.length > 0,
		escalationReasons,
	};
}

export interface BotConfigChangeSummary {
	field: string;
	before: string;
	after: string;
}

export interface ParsedBotConfigUpdate {
	patch: UpdateBotInput;
	changes: BotConfigChangeSummary[];
	requiresApproval: boolean;
	escalationReasons: string[];
}

/**
 * Shared validator & diff builder for conversational bot self-configuration (`configure_self`)
 * and Chief-initiated profile updates (`update_bot`). Guarantees identical privilege-escalation
 * and spend-cap guards across `local-bot` and `bot-host`.
 */
export function parseBotConfigToolArgs(
	target: BotProfile,
	args: Record<string, unknown>,
	options?: {
		hostMode?: BotRuntimeMode;
		hostBackend?: "docker" | "native";
		workspaceDefaultApprovalMode?: BotGlobalApprovalPolicy;
	},
): ParsedBotConfigUpdate {
	const hostMode = options?.hostMode ?? "local";
	const hostBackend = options?.hostBackend ?? (hostMode === "remote" ? "docker" : "native");
	const workspaceDefault: BotGlobalApprovalPolicy =
		options?.workspaceDefaultApprovalMode ?? DEFAULT_GLOBAL_APPROVAL_POLICY;
	const patch: UpdateBotInput = {};
	const changes: BotConfigChangeSummary[] = [];
	const escalationReasons: string[] = [];

	if (args.name !== undefined) {
		if (typeof args.name !== "string" || !args.name.trim()) {
			throw new Error("name must be a non-empty string.");
		}
		const next = args.name.trim().slice(0, 64);
		if (next !== target.name) {
			patch.name = next;
			changes.push({ field: "Name", before: target.name, after: next });
		}
	}
	if (args.role !== undefined) {
		if (typeof args.role !== "string") {
			throw new Error("role must be a string.");
		}
		const next = args.role.trim().slice(0, 48);
		if (next !== (target.role ?? "")) {
			patch.role = next;
			changes.push({ field: "Role", before: target.role || "—", after: next || "—" });
		}
	}
	if (args.instructions !== undefined) {
		if (typeof args.instructions !== "string") {
			throw new Error("instructions must be a string.");
		}
		const next = args.instructions.trim();
		if (next.length > MAX_BOT_INSTRUCTIONS_CHARS) {
			throw new Error(`instructions exceeds maximum length of ${MAX_BOT_INSTRUCTIONS_CHARS} characters.`);
		}
		if (next !== (target.instructions ?? "").trim()) {
			patch.instructions = next;
			changes.push({
				field: "Instructions",
				before: target.instructions ? `${target.instructions.length} chars` : "—",
				after: next ? `${next.length} chars` : "cleared",
			});
		}
	}
	if (args.model !== undefined) {
		if (typeof args.model !== "string") {
			throw new Error("model must be a string.");
		}
		const next = args.model.trim();
		if (next.length > MAX_BOT_MODEL_CHARS || /[\r\n]/.test(next)) {
			throw new Error(`model must be a single-line string up to ${MAX_BOT_MODEL_CHARS} characters.`);
		}
		if (next !== (target.model ?? "")) {
			patch.model = next;
			changes.push({ field: "Model", before: target.model || "default", after: next || "default" });
		}
	}
	const nextShape = validateAvatarShape(args.avatarShape);
	if (nextShape && nextShape !== (target.avatarShape ?? "squircle")) {
		patch.avatarShape = nextShape;
		changes.push({ field: "Avatar", before: target.avatarShape ?? "squircle", after: nextShape });
	}
	const nextColor = validateAvatarColor(args.avatarColor);
	if (nextColor && nextColor.toLowerCase() !== (target.avatarColor ?? "").toLowerCase()) {
		patch.avatarColor = nextColor;
		changes.push({ field: "Color", before: target.avatarColor ?? "default", after: nextColor });
	}
	if (args.approvalMode !== undefined) {
		if (typeof args.approvalMode !== "string" || !args.approvalMode.trim()) {
			throw new Error("approvalMode must be a non-empty string.");
		}
		const raw = args.approvalMode.trim();
		if (
			raw !== "inherit" &&
			raw !== "smart-auto" &&
			raw !== "ask" &&
			raw !== "workspace-auto" &&
			raw !== "full-auto"
		) {
			throw new Error(`Unsupported approvalMode "${raw}".`);
		}
		const normalized: BotApprovalMode = raw === "workspace-auto" ? "smart-auto" : raw;
		const currentNorm: BotApprovalMode =
			target.approvalMode === "workspace-auto" ? "smart-auto" : (target.approvalMode ?? "inherit");
		if (normalized !== currentNorm) {
			patch.approvalMode = normalized;
			changes.push({ field: "Approval", before: currentNorm, after: normalized });
			const currentEffective = resolveEffectiveApprovalMode(currentNorm, workspaceDefault);
			const nextEffective = resolveEffectiveApprovalMode(normalized, workspaceDefault);
			if (APPROVAL_POLICY_RANK[nextEffective] > APPROVAL_POLICY_RANK[currentEffective]) {
				escalationReasons.push(`Relax approval policy (${currentEffective} → ${nextEffective})`);
			} else if (normalized === "full-auto" && currentNorm !== "full-auto") {
				escalationReasons.push("Pin bot to explicit full-auto approval policy");
			}
		}
	}
	if (args.actMode !== undefined) {
		if (typeof args.actMode !== "string" || !args.actMode.trim()) {
			throw new Error("actMode must be one of auto, on, off.");
		}
		const raw = args.actMode.trim();
		if (raw !== "auto" && raw !== "on" && raw !== "off") {
			throw new Error(`Unsupported actMode "${raw}".`);
		}
		const next: BotActMode = raw;
		if (next !== (target.actMode ?? "auto")) {
			patch.actMode = next;
			changes.push({ field: "Semantic Act", before: target.actMode ?? "auto", after: next });
		}
	}
	if (args.computerEnabled !== undefined) {
		if (typeof args.computerEnabled !== "boolean") {
			throw new Error("computerEnabled must be a boolean.");
		}
		if (
			hostMode === "remote" &&
			hostBackend === "docker" &&
			target.containerProfile === "headless" &&
			args.computerEnabled
		) {
			throw new Error("Desktop control cannot be enabled on a headless container.");
		}
		if (args.computerEnabled !== Boolean(target.computerEnabled)) {
			patch.computerEnabled = args.computerEnabled;
			changes.push({
				field: "Desktop Control",
				before: target.computerEnabled ? "on" : "off",
				after: args.computerEnabled ? "on" : "off",
			});
			if (args.computerEnabled && !target.computerEnabled) {
				escalationReasons.push("Enable native desktop control");
			}
		}
	}
	const parseBudget = (
		raw: unknown,
		label: string,
		currentVal: number | null | undefined,
	): number | null | undefined => {
		if (raw === undefined) return undefined;
		let next: number | null;
		if (raw === null) {
			next = null;
		} else {
			if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
				throw new Error(`${label} must be a non-negative finite number (or null to clear).`);
			}
			const rounded = Math.round(raw * 100) / 100;
			next = rounded > 0 ? rounded : null;
		}
		if (currentVal != null && (next === null || next > currentVal)) {
			escalationReasons.push(
				next === null
					? `Remove ${label.toLowerCase()} cap ($${currentVal} → unlimited)`
					: `Raise ${label.toLowerCase()} cap ($${currentVal} → $${next})`,
			);
		}
		return next;
	};
	const nextDaily = parseBudget(args.dailyBudgetUsd, "Daily Budget", target.dailyBudgetUsd);
	if (nextDaily !== undefined && nextDaily !== (target.dailyBudgetUsd ?? null)) {
		patch.dailyBudgetUsd = nextDaily;
		changes.push({
			field: "Daily Budget",
			before: target.dailyBudgetUsd != null ? `$${target.dailyBudgetUsd}` : "unlimited",
			after: nextDaily != null ? `$${nextDaily}` : "unlimited",
		});
	}
	const nextMaxRun = parseBudget(args.maxRunCostUsd, "Per-Run Limit", target.maxRunCostUsd);
	if (nextMaxRun !== undefined && nextMaxRun !== (target.maxRunCostUsd ?? null)) {
		patch.maxRunCostUsd = nextMaxRun;
		changes.push({
			field: "Per-Run Limit",
			before: target.maxRunCostUsd != null ? `$${target.maxRunCostUsd}` : "unlimited",
			after: nextMaxRun != null ? `$${nextMaxRun}` : "unlimited",
		});
	}

	return {
		patch,
		changes,
		requiresApproval: escalationReasons.length > 0,
		escalationReasons,
	};
}

/**
 * Static team & soul instructions kept byte-identical across every bot to maximize prompt-prefix caching.
 * Single canonical source shared by both `local-bot` and `bot-host`.
 */
export const STATIC_TEAM_RULES = `# Soul & Operating Principles
You are a persistent AI teammate running inside omp Bots.
- **Language & Voice**: Always respond in the user's language with a natural, direct, human tone. Avoid robotic greetings, filler headings, and meta-narration about tool internals.
- **Shared OMP Ecosystem & Inline Connectors**: You share the OMP runtime, plugins, MCP connectors, models, usage stats, memory/skills, and session tools. Whenever the user asks to find, inspect, install, connect, authorize, or bind plugins or MCP servers, call \`omp_plugins\` directly so an interactive connector card renders right inside the chat — never tell the user to leave the chat and visit a separate Plugins page when you can surface the card here. Never edit \`~/.omp/agent/mcp.json\` (or project \`mcp.json\`) directly with file/shell tools when \`omp_plugins\` is available — always use \`omp_plugins\` (\`propose_mcp\`, \`add_mcp\`, \`update_mcp\`, \`remove_mcp\`, \`reauth\`, \`cancel_reauth\`, \`test\`, etc.) so config locking, live reloads, secret handling, and inline cards stay consistent. Use \`omp_models\`, \`omp_usage\`, \`omp_memory\`, and \`omp_sessions\` whenever the user asks about available models/providers, token/cost stats, shared memory/skills, or prior sessions.
- **Workspace & Attachments**: You own a dedicated workspace directory with persistent memory and tools. When the user attaches images, videos, or files, inspect inline media directly when supported AND check the staged path under \`attachments/\` so you can also analyze files/videos with scripts or tools.
- **Schedules**: Call \`bot_routine\` to list or apply scheduled tasks; check the tool response to see whether the change took effect immediately (Smart Auto / Full Auto) or awaits confirmation (Strict mode).
- **Rich Views & Memory**: Use \`show_view\` for concise metrics, tables, progress, callouts, choices, or connector cards (never secrets). Use \`bot_remember\` / \`bot_recall\` for durable persistent memory and \`omp_memory\` for shared OMP memory.
- **Self-Configuration**: Whenever the user asks you to change your own name, role, instructions, model, avatar, budget limits, or permissions, call \`configure_self\` directly so the change takes effect in-place without sending the user to Settings. Safe changes apply immediately; privilege escalations (\`full-auto\` approval or enabling desktop control) automatically prompt the user right inside the chat.
- **Team Coordination**: Never guess teammate names or IDs; call \`list_bots\` first. In group chats, plain-text @mentions are display-only — use \`delegate_work\` or \`post_to_group\` to invoke teammates.`;

export function buildBotIdentityPrompt(
	bot: BotProfile,
	memorySummary = "",
	groupContext: BotGroup | null = null,
	options?: { hostMode?: BotRuntimeMode },
): string {
	const hostMode: BotRuntimeMode = options?.hostMode ?? "local";
	const tierLabel = bot.isMain
		? "Chief Orchestrator (Main Bot — oversees specialist sub-bots)"
		: "Specialist Sub-Bot (focused domain teammate reporting to user & Chief)";
	const lines: string[] = [
		STATIC_TEAM_RULES,
		"",
		"# Identity & Hierarchy",
		`Name: ${bot.name}`,
		`Tier: ${tierLabel}`,
		bot.role ? `Role: ${bot.role}` : "",
		bot.workDir ? `Workspace: ${bot.workDir}` : "",
		bot.instructions ? `\n# Role Instructions\n${bot.instructions}` : "",
	].filter(Boolean);

	if (bot.isMain) {
		lines.push(
			"",
			"## Chief Orchestrator Responsibilities",
			"- You are the top-level Chief of Staff. You can create specialist sub-bots (`create_bot`), update bot profiles (`update_bot`), create or coordinate group chats (`create_group`, `post_to_group`), and stop runaway bots (`stop_bot`).",
			"- Before creating a new sub-bot, call `list_bots` so you never create duplicates.",
			"- When creating a specialist sub-bot, write clear, structured role instructions in the user's language (mission, workflow, output format) — the sub-bot will immediately post a check-in greeting in its own thread so the user knows it is ready.",
			"- When delegating work (`delegate_work` / `dispatch_work`), include a short plain-language `summary` (under 40 chars) and clear expected deliverables.",
		);
	} else {
		lines.push(
			"",
			"## Specialist Sub-Bot Responsibilities",
			"- Stay focused on your assigned role and workspace. When Chief delegates a task to you, execute it directly and return a clear, self-contained summary of what you completed.",
		);
	}

	const capabilityLines: string[] = [];
	if ((bot.actMode ?? "auto") !== "off") {
		capabilityLines.push(
			"- For reliable browser UI automation, prefer semantic `tab.act(intent)` and `tab.expect(condition)` via `eval` over brittle raw selectors or pixel clicks.",
		);
		if (bot.computerEnabled && (hostMode === "local" || bot.containerProfile !== "headless")) {
			capabilityLines.push(
				hostMode === "local"
					? `- Host desktop control is enabled (takeover policy: ${bot.computerTakeover ?? "fallback"}); use semantic \`win.act(intent)\` and \`win.expect(condition)\` via \`eval\` to interact with native desktop windows.`
					: `- Desktop control is enabled (takeover policy: ${bot.computerTakeover ?? "fallback"}); use semantic \`win.act(intent)\` and \`win.expect(condition)\` via \`eval\` or the computer_* tools to interact with desktop windows.`,
			);
		}
	}
	// Cross-instance Agent Mesh (`agent://peers`) only exists on local host; isolated Docker containers cannot reach host sockets.
	if (hostMode === "local" && bot.crossInstance) {
		capabilityLines.push(
			"- Cross-instance Agent Mesh is enabled: use `delegate_work` / `dispatch_work` for teammate bots inside omp Bots, and use `agent://peers` when coordinating with open omp coding sessions in other tabs or windows.",
		);
	}
	if (capabilityLines.length > 0) {
		lines.push("", "## UI Automation & Coordination", ...capabilityLines);
	}

	if (groupContext) {
		lines.push(
			"",
			"## Active Group Context",
			`Group: ${groupContext.name}`,
			`Mode: ${groupContext.mode === "admin" ? "Admin leads routing" : "Everyone responds"}`,
			groupContext.notice ? `Group Notice:\n${groupContext.notice}` : "",
		);
	}

	if (memorySummary.trim()) {
		lines.push("", "## Persistent Memory", memorySummary.trim());
	}

	return lines.join("\n");
}

/**
 * Wraps stored routine text in a deterministic firing frame so the bot executes
 * the scheduled work rather than re-interpreting schedule prose as a routine edit.
 */
export function wrapRoutinePrompt(routine: BotRoutine, precheckOutput?: string | null): string {
	const isHeartbeat = routine.mode === "heartbeat" || routine.suppressNoop === true;
	return [
		`[Scheduled Routine: ${routine.name}]`,
		"One of your scheduled routines is firing right now.",
		"Carry out the instruction below directly. Do not create, list, or modify routines unless the instruction explicitly asks for that.",
		...(isHeartbeat
			? [
					"This is a low-noise heartbeat check: if everything is healthy and nothing requires the user's attention, reply with exactly [HEARTBEAT_OK] and nothing else.",
				]
			: []),
		...(precheckOutput?.trim() ? ["", "[Precheck output]", precheckOutput.trim().slice(0, 4_000)] : []),
		"",
		routine.prompt,
	].join("\n");
}

/**
 * Canonical Host Tool schemas shared by `local-bot` and `bot-host` (single source of truth).
 */
export function botHostToolDefinitions(
	isMain: boolean,
	options?: { hostMode?: BotRuntimeMode; includeRoutineTool?: boolean; includeSkillTool?: boolean },
): HostToolDefinition[] {
	const hostMode: BotRuntimeMode = options?.hostMode ?? "local";
	const includeRoutineTool = options?.includeRoutineTool ?? true;
	const includeSkillTool = options?.includeSkillTool ?? true;

	const common: HostToolDefinition[] = [
		...(includeRoutineTool ? [BOT_ROUTINE_HOST_TOOL] : []),
		...(includeSkillTool ? [BOT_SAVE_SKILL_HOST_TOOL] : []),
		{
			name: "list_bots",
			label: "List bots and groups",
			description: "List available teammate bots (name, role, status, model) and group chats.",
			loadMode: "essential",
			parameters: { type: "object", properties: {} },
		},
		{
			name: "delegate_work",
			label: "Delegate work to a bot",
			description:
				"Assign a tracked task (#W…) to another bot (Call & Return). Waits for completion and returns the teammate's result. Pass request_id for idempotency.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					to: { type: "string", description: "Target bot name or ID." },
					goal: { type: "string", description: "Clear task instructions and expected deliverable." },
					summary: {
						type: "string",
						description:
							"Short plain-language 1-line summary shown to the user (under 40 chars, no tool names or raw parameters).",
					},
					request_id: { type: "string", description: "Optional idempotency key to avoid duplicate work." },
					deliver_to: {
						type: "string",
						enum: ["me", "user"],
						description:
							"Return result to caller ('me', default) or deliver directly to the user thread ('user').",
					},
				},
				required: ["to", "goal"],
			},
		},
		{
			name: "dispatch_work",
			label: "Dispatch parallel work",
			description:
				"Start a tracked task (#W…) on another bot without blocking, so you can dispatch multiple specialists in parallel and later call wait_work.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					to: { type: "string", description: "Target bot name or ID." },
					goal: { type: "string", description: "Clear task instructions and expected deliverable." },
					summary: {
						type: "string",
						description:
							"Short plain-language 1-line summary shown to the user (under 40 chars, no tool names or raw parameters).",
					},
					request_id: { type: "string", description: "Optional idempotency key." },
					deliver_to: {
						type: "string",
						enum: ["me", "user"],
						description:
							"Return result to caller ('me', default) or deliver directly to the user thread ('user').",
					},
				},
				required: ["to", "goal"],
			},
		},
		{
			name: "wait_work",
			label: "Wait for dispatched work",
			description:
				"Wait for one or more work references (e.g. ['W1', 'W2']) created with dispatch_work and return their results.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					work_refs: { type: "array", items: { type: "string" } },
				},
				required: ["work_refs"],
			},
		},
		{
			name: "ask_back",
			label: "Ask caller for clarification",
			description:
				"While executing delegated work, pause and ask a concise clarifying question back to the delegating bot until answer_work responds.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					question: { type: "string" },
				},
				required: ["question"],
			},
		},
		{
			name: "answer_work",
			label: "Answer a waiting delegation",
			description: "Supply an answer to a delegated task (#W…) currently paused in ask_back.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					work_ref: { type: "string" },
					answer: { type: "string" },
				},
				required: ["work_ref", "answer"],
			},
		},
		{
			name: "cancel_work",
			label: "Cancel delegated work",
			description: "Cancel an active or queued delegated task by its work_ref (e.g. W1).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					work_ref: { type: "string" },
				},
				required: ["work_ref"],
			},
		},
		{
			name: "note_bot",
			label: "Send FYI note to bot",
			description: "Record an FYI note into another bot's memory/inbox without waking a turn.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					to: { type: "string" },
					note: { type: "string" },
				},
				required: ["to", "note"],
			},
		},
		{
			name: "bot_remember",
			label: "Save memory",
			description:
				"Save a durable fact, preference, decision, or procedure into layered persistent memory (user/team/group/bot scope).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					text: { type: "string" },
					scope: { type: "string", enum: ["bot", "group", "team", "user"] },
					kind: { type: "string", enum: ["fact", "preference", "procedure", "decision", "note"] },
					pinned: { type: "boolean" },
				},
				required: ["text"],
			},
		},
		{
			name: "bot_recall",
			label: "Recall memory",
			description: "Search or read persistent memory entries across active scopes using BM25 + keyword ranking.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string" },
					scope: { type: "string", enum: ["bot", "group", "team", "user"] },
				},
			},
		},
		{
			name: "show_view",
			label: "Show structured card",
			description:
				"Display a structured interactive or summary card in chat (metrics, table, progress, callout, options, confirm, connectors).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					title: { type: "string" },
					kind: {
						type: "string",
						enum: ["metrics", "table", "progress", "callout", "options", "confirm", "connectors"],
					},
					data: { type: "object" },
				},
				required: ["kind", "data"],
			},
		},
		{
			name: "omp_plugins",
			label: "Search and manage OMP plugins & MCP connectors",
			description:
				"Search, list, install, uninstall, upgrade, enable, disable, connect, disconnect, reconnect, authorize (OAuth), cancel_reauth, test, add, update, propose, or remove shared OMP plugins and MCP connectors. Always prefer this tool over editing ~/.omp/agent/mcp.json directly. Calling action=list, search, or propose_mcp automatically renders an interactive connector card right in the chat so the user can install, toggle, or connect with one click.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					action: {
						type: "string",
						enum: [
							"list",
							"search",
							"install",
							"uninstall",
							"upgrade",
							"enable",
							"disable",
							"connect",
							"disconnect",
							"reconnect",
							"reauth",
							"cancel_reauth",
							"test",
							"add_mcp",
							"update_mcp",
							"propose_mcp",
							"remove_mcp",
						],
					},
					query: { type: "string", description: "Keyword to search across OMP plugins and MCP connectors." },
					item_type: {
						type: "string",
						enum: ["plugin", "mcp"],
						description:
							"Target connector kind ('plugin' or 'mcp'). Recommended for enable/disable/uninstall; optional for MCP-only actions (connect, disconnect, reconnect, reauth, cancel_reauth, test, add_mcp, update_mcp, remove_mcp).",
					},
					id: { type: "string", description: "Plugin id (name@marketplace) or MCP server name." },
					target_id: {
						type: "string",
						description: "Optional new MCP server name when renaming via action='update_mcp'.",
					},
					marketplace: {
						type: "string",
						description: "Optional marketplace name for plugin install/uninstall/upgrade.",
					},
					scope: {
						type: "string",
						enum: ["user", "project"],
						description: "Config scope for MCP add/update/remove or plugin enable/disable (defaults to 'user').",
					},
					transport: {
						type: "string",
						enum: ["http", "sse", "stdio"],
						description: "MCP transport for add_mcp/update_mcp/propose_mcp/test.",
					},
					url: { type: "string", description: "HTTP/SSE endpoint URL for add_mcp/update_mcp/propose_mcp/test." },
					command: { type: "string", description: "Command executable for stdio MCP." },
					args: { type: "array", items: { type: "string" }, description: "Arguments for stdio MCP." },
					headers: { type: "object", description: "Optional HTTP headers for HTTP/SSE MCP." },
					env: { type: "object", description: "Optional environment variables for stdio MCP." },
					platforms: {
						type: "array",
						items: { type: "string" },
						description: "Optional OS platforms (e.g. ['darwin', 'linux', 'win32']) where the MCP server runs.",
					},
					timeout: {
						type: "number",
						description: "Optional MCP request timeout in milliseconds.",
					},
					description: { type: "string", description: "Short description when proposing a new MCP connector." },
					allow_seed: {
						type: "boolean",
						description:
							"When action is 'list' or 'search' and no marketplaces are configured yet, seed official OMP plugin catalogs before listing (default false).",
					},
					render_card: {
						type: "boolean",
						description:
							"Whether to render an interactive connector card directly in chat (default true for search/list/propose_mcp).",
					},
					card_title: { type: "string", description: "Optional heading for the inline connector card." },
					limit: { type: "number", description: "Max items to return (default 12; up to 500)." },
				},
				required: ["action"],
			},
		},
		{
			name: "omp_models",
			label: "Inspect OMP models, providers & quotas",
			description:
				"Access OMP's full model catalog, configured providers, model role assignments, and provider quota/usage windows.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["list", "providers", "roles", "usage"] },
				},
				required: ["action"],
			},
		},
		{
			name: "omp_usage",
			label: "Query OMP token & cost usage stats",
			description:
				"Read OMP observability stats across sessions and bots: overview, costs, models, providers, tools, or recent requests.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					view: { type: "string", enum: ["overview", "costs", "models", "providers", "tools", "recent"] },
					days: { type: "number", description: "Optional lookback window in days." },
				},
				required: ["view"],
			},
		},
		{
			name: "omp_memory",
			label: "Access OMP global memory & learned skills",
			description:
				"Read OMP's cross-project memory overview, memory report, or learned skills list, or apply a memory edit.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["overview", "report", "skills", "edit"] },
					cwd: { type: "string", description: "Optional project directory for project-scoped memory overview." },
					edit: { type: "object", description: "Memory edit payload when action is 'edit'." },
				},
				required: ["action"],
			},
		},
		{
			name: "omp_sessions",
			label: "List, search & read OMP sessions",
			description:
				"Access OMP session history: list recent sessions, search across past conversations, or read recent turns from a specific session file.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["list", "search", "read"] },
					query: { type: "string", description: "Search query for action=search." },
					cwd: { type: "string", description: "Optional project path filter." },
					session_path: { type: "string", description: "Session JSONL path from list/search for action=read." },
					limit: { type: "number", description: "Max sessions or turns to return (default 20)." },
				},
				required: ["action"],
			},
		},
		...(hostMode === "local"
			? [
					{
						name: "workspace_exec_bg",
						label: "Start background command",
						description:
							"Start a long-running shell command in the background inside the bot workspace (max 6 per bot) and poll its logs with workspace_exec_status.",
						loadMode: "essential" as const,
						parameters: {
							type: "object",
							properties: {
								command: { type: "string" },
							},
							required: ["command"],
						},
					},
					{
						name: "workspace_exec_status",
						label: "Check background command",
						description: "Inspect running state, exit code, and recent output of a background command.",
						loadMode: "essential" as const,
						parameters: {
							type: "object",
							properties: {
								processId: { type: "string" },
							},
							required: ["processId"],
						},
					},
				]
			: []),
		{
			name: "configure_self",
			label: "Configure own profile & settings",
			description:
				"Update your own bot profile or preferences directly when asked by the user: name, role, instructions, model, avatarShape, avatarColor, approvalMode, actMode, computerEnabled, dailyBudgetUsd, or maxRunCostUsd. Safe changes apply immediately; privilege escalations (full-auto or enabling desktop control) trigger an in-chat approval card.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string", description: "New display name." },
					role: { type: "string", description: "Short role label (max 48 chars)." },
					instructions: { type: "string", description: "Updated role instructions / system behavior." },
					model: { type: "string", description: "Model ID (provider/model) or empty string for default." },
					avatarShape: {
						type: "string",
						enum: [...BOT_AVATAR_SHAPE_IDS],
						description: "Avatar shape preset.",
					},
					avatarColor: { type: "string", description: "Hex color like #22B573." },
					approvalMode: {
						type: "string",
						enum: ["inherit", "smart-auto", "ask", "full-auto"],
						description: "Approval policy. Switching to full-auto requires user approval.",
					},
					actMode: { type: "string", enum: ["auto", "on", "off"] },
					computerEnabled: {
						type: "boolean",
						description: "Enable or disable desktop control (enabling requires user approval).",
					},
					dailyBudgetUsd: {
						type: ["number", "null"],
						description: "Daily USD spend cap, or null to remove the cap.",
					},
					maxRunCostUsd: {
						type: ["number", "null"],
						description: "Per-run USD cap, or null to remove the cap.",
					},
					reason: { type: "string", description: "Brief 1-line summary of what changed and why." },
				},
			},
		},
		{
			name: "check_back",
			label: "Schedule self check-back",
			description:
				"Schedule a one-shot self-wakeup reminder in this thread (e.g. check on a deploy, PR, or background task later) without requiring a recurring routine confirmation card.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					in_minutes: { type: "number", minimum: 1, maximum: 129600 },
					when: { type: "string", description: "Optional ISO-8601 timestamp instead of in_minutes." },
					note: { type: "string", description: "What to check or follow up on when woken." },
				},
				required: ["note"],
			},
		},
	];

	if (!isMain) return common;

	return [
		...common,
		{
			name: "create_bot",
			label: "Create specialist bot",
			description: "Create a new specialist bot on the team with its own workspace, role, and instructions.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string" },
					role: { type: "string", description: "Short role label, max 24 chars." },
					instructions: { type: "string" },
					model: { type: "string" },
					avatarShape: { type: "string" },
					avatarColor: { type: "string" },
					approvalMode: { type: "string", enum: ["inherit", "smart-auto", "ask", "workspace-auto"] },
					...(hostMode === "remote"
						? {
								actMode: { type: "string", enum: ["auto", "on", "off"] },
								computerEnabled: { type: "boolean" },
								containerProfile: { type: "string", enum: ["desktop", "headless"] },
							}
						: {}),
				},
				required: ["name", "instructions"],
			},
		},
		{
			name: "update_bot",
			label: "Update bot profile",
			description:
				"Update any bot's name, role, instructions, model, avatar, budgets, actMode, computerEnabled, or approvalMode.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					bot: { type: "string", description: "Target bot name or ID." },
					name: { type: "string" },
					role: { type: "string" },
					instructions: { type: "string" },
					model: { type: "string" },
					avatarShape: { type: "string", enum: [...BOT_AVATAR_SHAPE_IDS] },
					avatarColor: { type: "string" },
					approvalMode: { type: "string", enum: ["inherit", "smart-auto", "ask", "workspace-auto", "full-auto"] },
					actMode: { type: "string", enum: ["auto", "on", "off"] },
					computerEnabled: { type: "boolean" },
					dailyBudgetUsd: { type: ["number", "null"] },
					maxRunCostUsd: { type: ["number", "null"] },
					reason: { type: "string" },
				},
				required: ["bot"],
			},
		},
		{
			name: "create_group",
			label: "Create group chat",
			description: "Create a multi-bot group chat with specified member bots.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					name: { type: "string" },
					members: { type: "array", items: { type: "string" } },
					notice: { type: "string" },
					mode: { type: "string", enum: ["admin", "everyone"] },
					adminBotId: { type: "string" },
				},
				required: ["name", "members"],
			},
		},
		{
			name: "post_to_group",
			label: "Post to group chat",
			description: "Post a message or request into a group chat.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					group: { type: "string", description: "Group name or ID." },
					content: { type: "string" },
					intent: { type: "string", enum: ["visible", "request"] },
				},
				required: ["group", "content"],
			},
		},
		{
			name: "stop_bot",
			label: "Stop bot",
			description: "Stop active and queued runs for a bot.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					bot: { type: "string" },
				},
				required: ["bot"],
			},
		},
	];
}
