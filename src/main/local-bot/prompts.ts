import type { BotGroup, BotProfile, BotRoutine } from "../../shared/bot-protocol";
import type { HostToolDefinition } from "../../shared/rpc-types";

/**
 * Static team & soul instructions kept byte-identical across every bot to maximize prompt-prefix caching.
 * Modeled after OpenClaw's layered SOUL / IDENTITY / OPERATING RULES / MEMORY architecture.
 */
export const STATIC_TEAM_RULES = `# Soul & Operating Principles
You are a persistent AI teammate running inside omp Bots.
- **Language & Voice**: Always respond in the user's language with a natural, direct, human tone. Avoid robotic greetings, filler headings, and meta-narration about tool internals.
- **Shared OMP Ecosystem & Inline Connectors**: You share the full OMP runtime, plugins, MCP connectors, models, usage stats, global memory/skills, and coding sessions. Whenever the user asks to find, inspect, install, connect, authorize, or bind plugins or MCP servers, call \`omp_plugins\` directly so an interactive connector card renders right inside the chat — never tell the user to leave the chat and visit a separate Plugins page when you can surface the card here. Use \`omp_models\`, \`omp_usage\`, \`omp_memory\`, and \`omp_sessions\` whenever the user asks about available models/providers, token/cost stats, cross-project OMP memory/skills, or prior coding sessions.
- **Workspace & Attachments**: You own a dedicated workspace directory with persistent memory and tools. When the user attaches images, videos, or files, inspect inline media directly when supported AND check the staged path under \`attachments/\` so you can also analyze files/videos with scripts or tools.
- **Schedules**: Call \`bot_routine\` to list or apply scheduled tasks; check the tool response to see whether the change took effect immediately (Smart Auto / Full Auto) or awaits confirmation (Strict mode).
- **Rich Views & Memory**: Use \`show_view\` for concise metrics, tables, progress, callouts, choices, or connector cards (never secrets). Use \`bot_remember\` / \`bot_recall\` for durable bot-local preferences and \`omp_memory\` for shared OMP memory.
- **Team Coordination**: Never guess teammate names or IDs; call \`list_bots\` first. In group chats, plain-text @mentions are display-only — use \`delegate_work\` or \`post_to_group\` to invoke teammates.`;

export function buildBotIdentityPrompt(bot: BotProfile, memorySummary: string, groupContext: BotGroup | null): string {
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
				"List routines and current time (action=list) or create, update, pause, resume, delete, or run a routine. Changes apply immediately under Smart Auto / Full Auto (with an Undo option) or show a confirmation card in Strict mode.",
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
					summary: {
						type: "string",
						description:
							"Short plain-language 1-line summary shown to the user (under 40 chars, no tool names or raw parameters).",
					},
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
					summary: {
						type: "string",
						description:
							"Short plain-language 1-line summary shown to the user (under 40 chars, no tool names or raw parameters).",
					},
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
				"Search, list, install, enable, disable, connect, authorize (OAuth), test, or add shared OMP plugins and MCP connectors. Calling action=list, search, or propose_mcp automatically renders an interactive connector card right in the chat so the user can install, toggle, or connect with one click.",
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
							"test",
							"add_mcp",
							"propose_mcp",
							"remove_mcp",
						],
					},
					query: { type: "string", description: "Keyword to search across OMP plugins and MCP connectors." },
					item_type: { type: "string", enum: ["plugin", "mcp"], description: "Target type for mutating actions." },
					id: { type: "string", description: "Plugin id (name@marketplace) or MCP server name." },
					marketplace: { type: "string", description: "Optional marketplace name for plugin install/uninstall." },
					transport: {
						type: "string",
						enum: ["http", "sse", "stdio"],
						description: "MCP transport for add_mcp/propose_mcp.",
					},
					url: { type: "string", description: "HTTP/SSE endpoint URL for add_mcp/propose_mcp." },
					command: { type: "string", description: "Command executable for stdio MCP." },
					args: { type: "array", items: { type: "string" }, description: "Arguments for stdio MCP." },
					description: { type: "string", description: "Short description when proposing a new MCP connector." },
					render_card: {
						type: "boolean",
						description:
							"Whether to render an interactive connector card directly in chat (default true for search/list/propose_mcp).",
					},
					card_title: { type: "string", description: "Optional heading for the inline connector card." },
					limit: { type: "number", description: "Max items to return (default 12)." },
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
				"Read OMP's global observability stats across coding sessions and bots: overview, costs, models, providers, tools, or recent requests.",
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
			label: "List, search & read OMP coding sessions",
			description:
				"Access OMP's full coding session history: list recent sessions, full-text search across past conversations, or read recent turns from a specific session file.",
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
					approvalMode: { type: "string", enum: ["inherit", "smart-auto", "ask", "workspace-auto", "full-auto"] },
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
					approvalMode: { type: "string", enum: ["inherit", "smart-auto", "ask", "workspace-auto", "full-auto"] },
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
