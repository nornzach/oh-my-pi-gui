import type { BotContextUsageSnapshot } from "../bot-protocol";
import { redactPreservingVaultPlaceholders } from "./secret-vault";

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNonNegativeNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Extracts a normalized BotContextUsageSnapshot from `omp` RPC `get_state` and optional
 * `get_context_report` data payloads, preserving prior compaction metadata when omitted.
 */
export function extractContextUsageFromState(
	botId: string,
	stateData: unknown,
	reportData?: unknown,
	prev?: BotContextUsageSnapshot | null,
	overrides?: Partial<Pick<BotContextUsageSnapshot, "compacting" | "lastCompactedAt" | "lastSavedTokens">>,
): BotContextUsageSnapshot | null {
	const stateObj = isRecord(stateData) ? stateData : null;
	const reportObj = isRecord(reportData) ? reportData : null;
	const breakdownObj = reportObj && isRecord(reportObj.breakdown) ? reportObj.breakdown : null;
	const stateUsage = stateObj && isRecord(stateObj.contextUsage) ? stateObj.contextUsage : null;
	const stateModel = stateObj && isRecord(stateObj.model) ? stateObj.model : null;

	const contextWindow =
		asNonNegativeNumber(breakdownObj?.contextWindow) ??
		asNonNegativeNumber(reportObj?.contextWindow) ??
		asNonNegativeNumber(stateUsage?.contextWindow) ??
		asNonNegativeNumber(stateModel?.contextWindow) ??
		prev?.contextWindow ??
		0;

	const tokensUsed =
		asNonNegativeNumber(breakdownObj?.usedTokens) ??
		asNonNegativeNumber(stateUsage?.tokens) ??
		asNonNegativeNumber(stateUsage?.usedTokens) ??
		prev?.tokensUsed ??
		0;

	if (contextWindow <= 0 && tokensUsed <= 0 && !prev) return null;

	const explicitPercent = asNonNegativeNumber(stateUsage?.percent);
	const computedPercent =
		contextWindow > 0 ? Math.min(100, Math.max(0, Math.round((tokensUsed / contextWindow) * 1000) / 10)) : 0;
	const percent = explicitPercent !== null ? Math.min(100, Math.max(0, explicitPercent)) : computedPercent;

	let breakdown: BotContextUsageSnapshot["breakdown"] = prev?.breakdown;
	if (breakdownObj) {
		const sysPrompt =
			(asNonNegativeNumber(breakdownObj.systemPromptTokens) ?? 0) +
			(asNonNegativeNumber(breakdownObj.instructionFilesTokens) ?? 0) +
			(asNonNegativeNumber(breakdownObj.skillsTokens) ?? 0);
		const memory = asNonNegativeNumber(breakdownObj.systemContextTokens) ?? 0;
		const tools = asNonNegativeNumber(breakdownObj.systemToolsTokens) ?? 0;
		const messages = asNonNegativeNumber(breakdownObj.messagesTokens) ?? 0;
		if (sysPrompt + memory + tools + messages > 0) {
			breakdown = {
				systemPrompt: sysPrompt,
				memory,
				tools,
				messages,
			};
		}
	}

	return {
		botId,
		tokensUsed: Math.round(tokensUsed),
		contextWindow: Math.round(contextWindow),
		percent,
		...(breakdown ? { breakdown } : {}),
		compacting: overrides?.compacting ?? false,
		lastCompactedAt:
			overrides?.lastCompactedAt !== undefined ? overrides.lastCompactedAt : (prev?.lastCompactedAt ?? null),
		lastSavedTokens:
			overrides?.lastSavedTokens !== undefined ? overrides.lastSavedTokens : (prev?.lastSavedTokens ?? null),
		updatedAt: Date.now(),
	};
}

export interface PromptSuggestionEligibilityInput {
	enabled: boolean;
	runState: string;
	trigger: string;
	source?: string | null;
	groupId?: string | null;
	routineId?: string | null;
	workRef?: string | null;
	isSilentBackground: boolean;
	queuedCount: number;
	assistantReply: string;
}

/**
 * Strict eligibility gate for warm-cache next-message ghost prompt suggestions.
 * Silent tracks, routines, groups, delegations, errors, and busy queues NEVER trigger suggestions.
 */
export function shouldGeneratePromptSuggestion(input: PromptSuggestionEligibilityInput): boolean {
	if (!input.enabled) return false;
	if (input.runState !== "succeeded") return false;
	if (input.trigger !== "message") return false;
	if (input.source && input.source !== "chat") return false;
	if (input.groupId || input.routineId || input.workRef) return false;
	if (input.isSilentBackground) return false;
	if (input.queuedCount > 0) return false;
	if (input.assistantReply.trim().length < 12) return false;
	return true;
}

const SCRIPT_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
	{ name: "han", re: /\p{Script=Han}/u },
	{ name: "kana", re: /[\p{Script=Hiragana}\p{Script=Katakana}]/u },
	{ name: "hangul", re: /\p{Script=Hangul}/u },
	{ name: "cyrillic", re: /\p{Script=Cyrillic}/u },
	{ name: "arabic", re: /\p{Script=Arabic}/u },
	{ name: "thai", re: /\p{Script=Thai}/u },
	{ name: "devanagari", re: /\p{Script=Devanagari}/u },
	{ name: "hebrew", re: /\p{Script=Hebrew}/u },
];

function extractNonLatinScripts(text: string): Set<string> {
	const found = new Set<string>();
	for (const { name, re } of SCRIPT_PATTERNS) {
		if (re.test(text)) found.add(name);
	}
	return found;
}

/**
 * Returns true if every non-Latin Unicode script present in `suggestion` also appeared in at least
 * one of the user's recent messages (Latin/ASCII/digits/punctuation are always permitted).
 */
export function matchesUserScripts(suggestion: string, recentUserMessages: readonly string[]): boolean {
	const suggestionScripts = extractNonLatinScripts(suggestion);
	if (suggestionScripts.size === 0) return true;
	const allowedScripts = new Set<string>();
	for (const msg of recentUserMessages.slice(-5)) {
		for (const script of extractNonLatinScripts(msg)) {
			allowedScripts.add(script);
		}
	}
	for (const script of suggestionScripts) {
		if (!allowedScripts.has(script)) return false;
	}
	return true;
}

const META_OR_ASSISTANT_RE =
	/^(?:none|n\/a|null|nothing|no suggestion|no follow-?up|done|ok|okay|thanks|thank you|sure[,!.\s]|certainly[,!.\s]|of course[,!.\s]|i can\b|i'd be happy\b|let me know\b|how can i help\b|would you like me to\b|好的，我可以|当然，我可以|如果你需要|有什么我可以帮|无需继续|没有建议)/i;

const LEADING_PREFIX_RE = /^(?:(?:next|suggestion|suggested|follow[- ]?up|user|prompt|下一句|建议|追问)\s*[:：]\s*)/i;

const VAULT_OR_REDACTED_RE = /\[VAULT:[^\]]+\]|\[REDACTED[^\]]*\]/i;

const GHOST_CREDENTIAL_FRAGMENT_RE =
	/\b(?:sk-[a-zA-Z0-9_-]{6,}|gh[pousr]_[a-zA-Z0-9]{6,}|glpat-[a-zA-Z0-9_-]{6,}|xox[baprs]-[a-zA-Z0-9-]{6,}|AKIA[0-9A-Z]{6,}|ASIA[0-9A-Z]{6,}|AIza[0-9A-Za-z_-]{8,}|whsec_[a-zA-Z0-9_-]{6,}|eyJ[A-Za-z0-9_-]{8,}|\d{6,12}:AA[A-Za-z0-9_-]{6,}|(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,})/i;

function decodePercentBestEffort(text: string): string {
	if (!text.includes("%")) return text;
	try {
		return decodeURIComponent(text);
	} catch {
		return text.replace(/%[0-9a-fA-F]{2}/g, hex => {
			try {
				return decodeURIComponent(hex);
			} catch {
				return hex;
			}
		});
	}
}

function containsSecretFragment(haystack: string, secret: string): boolean {
	if (secret.length < 6) return false;
	if (haystack.includes(secret)) return true;
	if (secret.length >= 10) {
		const prefix = secret.slice(0, 8);
		const suffix = secret.slice(-8);
		if (haystack.includes(prefix) || haystack.includes(suffix)) return true;
	}
	return false;
}

/**
 * Sanitizes, secret-checks, and script-validates a raw model suggestion before surfacing it
 * as composer ghost text. Returns `null` if the text is empty, meta-filler, secret-bearing,
 * too long, or in an unexpected script.
 */
export function sanitizePromptSuggestion(
	raw: string,
	recentUserMessages: readonly string[],
	extraSecrets?: readonly string[],
): string | null {
	if (!raw || typeof raw !== "string") return null;
	// Take first non-empty line, strip markdown/quote wrappers and meta prefixes
	const firstLine =
		raw
			.split(/\r?\n/)
			.map(line => line.trim())
			.find(Boolean) ?? "";
	if (!firstLine) return null;

	const cleaned = firstLine
		.replace(/^[-*•>\d.)\s]+(?=\S)/, "")
		.replace(LEADING_PREFIX_RE, "")
		.replace(/^[`"“”'‘’「」『』]+|[`"“”'‘’「」『』]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();

	if (!cleaned) return null;
	if (cleaned.length < 4 || cleaned.length > 100) return null;
	if (META_OR_ASSISTANT_RE.test(cleaned)) return null;

	// Never show vault placeholders, raw/encoded/truncated credentials, or known vault secrets
	const decoded = decodePercentBestEffort(cleaned);
	const variants = decoded !== cleaned ? [cleaned, decoded] : [cleaned];
	for (const candidate of variants) {
		if (VAULT_OR_REDACTED_RE.test(candidate)) return null;
		if (GHOST_CREDENTIAL_FRAGMENT_RE.test(candidate)) return null;
		if (redactPreservingVaultPlaceholders(candidate) !== candidate) return null;
		if (extraSecrets && extraSecrets.length > 0) {
			for (const secret of extraSecrets) {
				if (containsSecretFragment(candidate, secret)) return null;
			}
		}
	}

	if (!matchesUserScripts(cleaned, recentUserMessages)) return null;
	return cleaned;
}

/**
 * Builds the ultra-lightweight warm-cache `btw` question asking the model to predict ONE natural
 * next user follow-up message (<= 40 tokens, zero tool calls, same language as the user).
 */
export function buildPromptSuggestionQuestion(
	recentMessages: ReadonlyArray<{ role: string; content: string }>,
): string {
	const snippet = recentMessages
		.slice(-4)
		.map(m => `${m.role === "user" ? "User" : "Assistant"}: ${m.content.replace(/\s+/g, " ").trim().slice(0, 260)}`)
		.join("\n");
	return [
		"Predict ONE short, natural follow-up message the USER would likely type next to continue this conversation.",
		"Rules:",
		"- Output ONLY the user's next message text, on a single line, with NO quotes, NO prefix, NO explanation.",
		"- Write from the USER's perspective (not the assistant's), in the EXACT same language as the user's recent messages.",
		"- Keep it concise: <= 12 words (or <= 24 CJK characters), max 90 characters.",
		"- Do NOT include any API keys, tokens, passwords, or secrets.",
		"- If the task feels completely finished with no natural next step, output literally: NONE",
		...(snippet ? ["", "Recent context:", snippet] : []),
	].join("\n");
}
