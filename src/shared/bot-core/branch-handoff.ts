import type { BotMessage } from "../bot-protocol";
import { redactPreservingVaultPlaceholders } from "./secret-vault";

export const BRANCH_HANDOFF_MAX_CHARS = 32_000;

export const BRANCH_NOTE =
	"[BRANCH_NOTE: This conversation branched from an earlier message in the main thread. Workspace files, git state, external services, and side effects were NOT rolled back to that point in time. Verify current filesystem or external state before assuming earlier state still holds.]";

/**
 * Derives a compact, readable tab title for a newly created branch thread from the
 * message text at the branch point.
 */
export function sanitizeBranchTitle(seedText: string | null | undefined, fallback = "Branch"): string {
	const cleaned = (seedText ?? "")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/[`*_#>[\]()]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return fallback;
	if (cleaned.length <= 32) return cleaned;
	return `${cleaned.slice(0, 31).trimEnd()}…`;
}

/**
 * Builds a deterministic, secret-redacted handoff packet (<= maxChars) for the first turn
 * of a branched conversation thread. Preserves the most recent turns up to the branch point
 * and prepends an explicit BRANCH_NOTE explaining that workspace files were not rolled back.
 */
export function buildBranchHandoffPacket(
	messages: ReadonlyArray<Pick<BotMessage, "role" | "content" | "createdAt">>,
	options?: {
		botName?: string | null;
		branchTitle?: string | null;
		maxChars?: number;
	},
): string {
	const maxChars = Math.max(1024, Math.min(options?.maxChars ?? BRANCH_HANDOFF_MAX_CHARS, 64_000));
	const headerLines = [
		BRANCH_NOTE,
		options?.branchTitle ? `Branch title: ${options.branchTitle}` : null,
		options?.botName ? `Assistant: ${options.botName}` : null,
		"Prior conversation transcript up to the branch point (oldest to newest):",
	].filter(Boolean);
	const header = `${headerLines.join("\n")}\n\n`;
	const footer = "\n\n[END_BRANCH_CONTEXT]\nContinue naturally from this branch point while respecting BRANCH_NOTE.";
	const budget = Math.max(256, maxChars - header.length - footer.length);

	const formattedEntries: string[] = [];
	for (const msg of messages) {
		if (msg.role !== "user" && msg.role !== "assistant") continue;
		const body = redactPreservingVaultPlaceholders(msg.content).trim();
		if (!body) continue;
		const speaker = msg.role === "user" ? "User" : "Assistant";
		formattedEntries.push(`${speaker}: ${body}`);
	}

	if (formattedEntries.length === 0) {
		return `${BRANCH_NOTE}\n\nContinue naturally from this branch point.`;
	}

	// Keep the most recent turns closest to the branch point within budget.
	const keptReversed: string[] = [];
	let used = 0;
	let omittedCount = 0;
	for (let i = formattedEntries.length - 1; i >= 0; i -= 1) {
		const entry = formattedEntries[i]!;
		const separatorCost = keptReversed.length > 0 ? 2 : 0;
		if (used + separatorCost + entry.length <= budget) {
			keptReversed.push(entry);
			used += separatorCost + entry.length;
			continue;
		}
		// If even the newest single message exceeds the budget, take its tail cleanly.
		if (keptReversed.length === 0) {
			const tailBudget = Math.max(120, budget - 32);
			keptReversed.push(`…[truncated earlier text]\n${entry.slice(-tailBudget)}`);
			used = budget;
		}
		omittedCount = i + (keptReversed.length === 1 && used === budget ? 0 : 1);
		break;
	}

	const transcript = keptReversed.reverse().join("\n\n");
	const omitNotice =
		omittedCount > 0 ? `[... ${omittedCount} earlier message(s) omitted to fit branch handoff budget ...]\n\n` : "";

	const assembled = `${header}${omitNotice}${transcript}${footer}`;
	return assembled.length > maxChars ? `${assembled.slice(0, maxChars - 1)}…` : assembled;
}
