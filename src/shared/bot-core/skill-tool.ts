import type { HostToolDefinition } from "../rpc-types";
import { safeSlice } from "./message-utils";
import { redactBotSecrets } from "./secrets";

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const MAX_SKILL_CONTENT_CHARS = 32_000;

export const BOT_SAVE_SKILL_HOST_TOOL: HostToolDefinition = {
	name: "bot_save_skill",
	label: "Save reusable skill",
	description:
		"Crystallize a proven multi-step procedure or workflow into a reusable SKILL.md managed skill so future runs can follow it reliably.",
	loadMode: "essential",
	parameters: {
		type: "object",
		properties: {
			name: {
				type: "string",
				description: "Lowercase hyphenated skill slug (2-63 chars, e.g. 'release-preflight').",
			},
			description: {
				type: "string",
				description: "One-line trigger description explaining when this skill should be used.",
			},
			content: {
				type: "string",
				description: "Complete markdown instructions, steps, and verification checks for the skill.",
			},
		},
		required: ["name", "description", "content"],
	},
};

export interface ValidatedBotSkill {
	name: string;
	description: string;
	markdown: string;
}

export function validateAndFormatBotSkill(args: Record<string, unknown>): ValidatedBotSkill {
	const rawName = typeof args.name === "string" ? args.name.trim().toLowerCase() : "";
	if (!SKILL_NAME_RE.test(rawName)) {
		throw new Error("Skill name must be 2-63 lowercase letters, digits, or hyphens starting with alphanumeric.");
	}
	const rawDescription = typeof args.description === "string" ? args.description.replace(/\s+/g, " ").trim() : "";
	if (!rawDescription || rawDescription.length > 280) {
		throw new Error("Skill description is required and must be at most 280 characters.");
	}
	const rawContent = typeof args.content === "string" ? args.content.trim() : "";
	if (!rawContent) {
		throw new Error("Skill content is required.");
	}
	const cleanDescription = redactBotSecrets(rawDescription);
	const cleanBody = safeSlice(redactBotSecrets(rawContent), MAX_SKILL_CONTENT_CHARS);
	const yamlDesc = JSON.stringify(cleanDescription);
	const markdown = `---\nname: ${rawName}\ndescription: ${yamlDesc}\n---\n\n${cleanBody}\n`;
	return { name: rawName, description: cleanDescription, markdown };
}
