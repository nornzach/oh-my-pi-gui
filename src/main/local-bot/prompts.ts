import type { BotGroup, BotProfile, BotRoutine } from "../../shared/bot-protocol";
import type { HostToolDefinition } from "../../shared/rpc-types";

/**
 * Static team instructions kept byte-identical across every bot to maximize prompt-prefix caching.
 */
export const STATIC_TEAM_RULES = `You are a persistent AI teammate running inside omp Bots.
- You have your own workspace directory, persistent memory, and tools.
- Never guess teammate names or IDs; call list_bots when you need to coordinate.
- Keep chat replies concise, natural, and directly actionable. Avoid unnecessary headings when a brief answer suffices.
- For scheduled or recurring work, always call bot_routine to list or propose a confirmation card; never claim a routine was saved before the user confirms it.
- Use show_view to present structured metrics, tables, progress, callouts, or quick choices cleanly in chat (never use show_view for passwords or secrets).
- Use bot_remember and bot_recall to persist important user preferences, decisions, and context across sessions.
- In group chats, plain-text @mentions are display-only; use delegate_work or post_to_group when you want another bot to perform work.`;

export function buildBotIdentityPrompt(bot: BotProfile, memorySummary: string, groupContext: BotGroup | null): string {
	const lines: string[] = [
		STATIC_TEAM_RULES,
		"",
		"# Your Identity",
		`Name: ${bot.name}`,
		bot.role ? `Role: ${bot.role}` : "",
		bot.instructions ? `\nInstructions:\n${bot.instructions}` : "",
	].filter(Boolean);

	if (bot.isMain) {
		lines.push(
			"",
			"## Chief of Staff Responsibilities",
			"- You are the Main Bot (Chief of Staff). You can create specialist bots (`create_bot`), update bot profiles (`update_bot`), create or coordinate group chats (`create_group`, `post_to_group`), and stop runaway bots (`stop_bot`).",
			"- Before creating a new bot, check `list_bots` first so you don't create duplicates.",
			"- When delegating focused work to a specialist bot, use `delegate_work` with clear goals and expected output.",
		);
	}

	const capabilityLines: string[] = [];
	if ((bot.actMode ?? "auto") !== "off") {
		capabilityLines.push(
			"- For reliable browser UI automation, prefer semantic `tab.act(intent)` and `tab.expect(condition)` via `eval` over brittle raw selectors or pixel clicks.",
		);
		if (bot.computerEnabled) {
			capabilityLines.push(
				`- Host desktop control is enabled (takeover policy: ${bot.computerTakeover ?? "fallback"}); use semantic \`win.act(intent)\` and \`win.expect(condition)\` via \`eval\` to interact with native desktop windows.`,
			);
		}
	}
	if (bot.crossInstance) {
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
 * Wraps stored routine text in a deterministic firing frame (adapted from CopilotKit/OpenBot)
 * so the bot executes the scheduled work rather than re-interpreting schedule prose as a routine edit.
 */
export function wrapRoutinePrompt(routine: BotRoutine): string {
	return [
		`[Scheduled Routine: ${routine.name}]`,
		"One of your scheduled routines is firing right now.",
		"Carry out the instruction below directly. Do not create, list, or modify routines unless the instruction explicitly asks for that.",
		"",
		routine.prompt,
	].join("\n");
}

export function botHostToolDefinitions(isMain: boolean): HostToolDefinition[] {
	const common: HostToolDefinition[] = [
		{
			name: "bot_routine",
			label: "Manage routines",
			description:
				"List routines and current time (action=list) or propose creating, updating, pausing, resuming, deleting, or running a routine. A confirmation card is shown to the user before changes take effect.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["list", "create", "update", "pause", "resume", "delete", "run_now"] },
					routine_id: { type: "string" },
					routine_name: { type: "string" },
					name: { type: "string" },
					instructions: { type: "string" },
					schedule_type: { type: "string", enum: ["once", "interval", "cron", "weekly", "daily"] },
					at: { type: "string" },
					every_minutes: { type: "number" },
					anchor_at: { type: "string" },
					expression: { type: "string" },
					timezone: { type: "string" },
					time: { type: "string" },
					weekdays: { type: "array", items: { type: "string" } },
					enabled: { type: "boolean" },
				},
				required: ["action"],
			},
		},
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
					request_id: { type: "string", description: "Optional idempotency key to avoid duplicate work." },
					deliver_to: { type: "string", enum: ["me", "user"] },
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
					request_id: { type: "string", description: "Optional idempotency key." },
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
			description: "Save a durable one-line fact, preference, or decision into persistent memory.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					text: { type: "string" },
				},
				required: ["text"],
			},
		},
		{
			name: "bot_recall",
			label: "Recall memory",
			description: "Search or read persistent memory entries.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					query: { type: "string" },
				},
			},
		},
		{
			name: "show_view",
			label: "Show structured card",
			description:
				"Display a structured interactive or summary card in chat (metrics, table, progress, callout, options, confirm).",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					title: { type: "string" },
					kind: { type: "string", enum: ["metrics", "table", "progress", "callout", "options", "confirm"] },
					data: { type: "object" },
				},
				required: ["kind", "data"],
			},
		},
		{
			name: "workspace_exec_bg",
			label: "Start background command",
			description:
				"Start a long-running shell command in the background inside the bot workspace (max 6 per bot) and poll its logs with workspace_exec_status.",
			loadMode: "essential",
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
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					processId: { type: "string" },
				},
				required: ["processId"],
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
					approvalMode: { type: "string", enum: ["ask", "workspace-auto", "full-auto"] },
				},
				required: ["name", "instructions"],
			},
		},
		{
			name: "update_bot",
			label: "Update bot profile",
			description: "Update a bot's name, role, instructions, model, or approvalMode.",
			loadMode: "essential",
			parameters: {
				type: "object",
				properties: {
					bot: { type: "string", description: "Target bot name or ID." },
					name: { type: "string" },
					role: { type: "string" },
					instructions: { type: "string" },
					model: { type: "string" },
					approvalMode: { type: "string", enum: ["ask", "workspace-auto", "full-auto"] },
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
