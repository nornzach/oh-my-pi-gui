import type { HostToolDefinition } from "../rpc-types";

/**
 * Shared `bot_routine` host tool definition used by both `local-bot` and `bot-host`.
 * Running routines over the authenticated RPC exec pipe eliminates the need for bot
 * containers to make HTTP callbacks back to the control plane.
 */
export const BOT_ROUTINE_HOST_TOOL: HostToolDefinition = {
	name: "bot_routine",
	label: "Manage routines",
	description:
		"List routines and current time (action=list) or create, update, pause, resume, delete, or run a routine. Supports heartbeat/suppressNoop quiet checks, precheck_command probes, per-routine model/gateModel overrides, executive tracks, and (for Chief) managing specialist sub-bot routines via target_bot_id or standing team-group standups/retrospectives via target_group_id. Changes apply immediately under Smart Auto / Executive Auto / Full Auto (with Undo) or show a confirmation card in Strict mode.",
	loadMode: "essential",
	parameters: {
		type: "object",
		properties: {
			action: { type: "string", enum: ["list", "create", "update", "pause", "resume", "delete", "run_now"] },
			routine_id: { type: "string" },
			routine_name: { type: "string" },
			target_bot_id: {
				type: "string",
				description:
					"Optional sub-bot ID (Chief only) to list or manage routines belonging to a specialist sub-bot.",
			},
			target_group_id: {
				type: "string",
				description:
					"Optional group name or ID (Chief only) so this routine runs as a standing low-noise group check-in or roundtable (use suppress_noop=true so quiet ticks emit [HEARTBEAT_OK] without spamming the group).",
			},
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
			mode: {
				type: "string",
				enum: ["full", "heartbeat"],
				description: "Run mode: 'full' (default) or 'heartbeat' for low-noise periodic checks.",
			},
			suppress_noop: {
				type: "boolean",
				description: "When true, suppress chat bubbles if the run replies with [HEARTBEAT_OK].",
			},
			precheck_command: {
				type: "string",
				description: "Optional lightweight shell command run before waking the LLM.",
			},
			model: {
				type: "string",
				description: "Optional model override (provider/model) for this routine.",
			},
			gate_model: {
				type: "string",
				description: "Optional fast/cheap model used to gate heartbeat runs.",
			},
			misfire_policy: {
				type: "string",
				enum: ["skip", "fire_once"],
				description: "Policy for scheduled runs missed while offline.",
			},
			track: {
				type: "string",
				enum: ["heartbeat", "sleep_dream", "proactive_exec", "weekly_evolution", "custom"],
				description: "Executive background track framing for this routine.",
			},
		},
		required: ["action"],
	},
};
