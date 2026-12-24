/**
 * Shared connector-mutation conversation notes: the `[Connector updated]`
 * system-note literal, the per-bot pending-note cap, and the
 * `[Recent Connector Updates]` prompt block injected into the next turn.
 * Kept in one place so local-bot and bot-host wording never drifts.
 */
import type { BotConnectorActionInput, BotConnectorActionResult } from "../bot-protocol";
import { redactBotSecrets } from "./secrets";

export const MAX_PENDING_CONNECTOR_NOTES = 10;

export function buildConnectorUpdateNote(input: BotConnectorActionInput, result: BotConnectorActionResult): string {
	const safeSummary = redactBotSecrets(result.message || `${input.itemType} ${input.id} ${input.action}`).slice(
		0,
		300,
	);
	return `[Connector updated] ${safeSummary}`;
}

export function appendConnectorNote(notes: Map<string, string[]>, botId: string, note: string): void {
	const pending = notes.get(botId) ?? [];
	pending.push(note);
	if (pending.length > MAX_PENDING_CONNECTOR_NOTES) {
		pending.splice(0, pending.length - MAX_PENDING_CONNECTOR_NOTES);
	}
	notes.set(botId, pending);
}

export function formatConnectorNotesBlock(notes: readonly string[] | undefined): string {
	return notes && notes.length > 0 ? `[Recent Connector Updates]\n${notes.map(n => `- ${n}`).join("\n")}\n\n` : "";
}
