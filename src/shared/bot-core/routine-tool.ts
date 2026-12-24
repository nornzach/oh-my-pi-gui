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
};
