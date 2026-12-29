import { redactPreservingVaultPlaceholders } from "./secret-vault";

export const PRECHECK_MAX_STDOUT_BYTES = 64 * 1024;
export const PRECHECK_MAX_CONTEXT_CHARS = 16 * 1024;
export const PRECHECK_MAX_ARGV_ARGS = 64;

const CLOSING_PRECHECK_TAG_RE = /<\s*\/\s*precheck-context/gi;

export interface PrecheckDecision {
	wakeAgent: boolean;
	mode: "json" | "exit-code";
	note: string | null;
	context: string | null;
	rawStdoutTruncated: boolean;
}

/**
 * Validates an optional no-shell direct-exec `precheckArgv` vector (M8):
 * - Must be a non-empty array of strings (`1..64` entries).
 * - Executable (`argv[0]`) must be non-blank.
 * - Zero NUL (`\0`) bytes permitted in any element.
 * Returns a clean defensive copy when valid, or `null` otherwise.
 */
export function validatePrecheckArgv(argv: unknown): string[] | null {
	if (!Array.isArray(argv) || argv.length === 0 || argv.length > PRECHECK_MAX_ARGV_ARGS) {
		return null;
	}
	const out: string[] = [];
	for (let i = 0; i < argv.length; i += 1) {
		const item = argv[i];
		if (typeof item !== "string" || item.includes("\0")) {
			return null;
		}
		if (i === 0 && item.trim().length === 0) {
			return null;
		}
		out.push(item);
	}
	return out;
}

/**
 * Escapes closing `</precheck-context` tags case-insensitively (including whitespace variants)
 * so untrusted precheck stdout cannot break out of `<precheck-context>...</precheck-context>`.
 */
export function escapePrecheckContextTag(text: string): string {
	if (!text) return text;
	return text.replace(CLOSING_PRECHECK_TAG_RE, match => `&lt;${match.slice(1)}`);
}

function capAndRedact(raw: string, maxChars: number, options?: { escapeContextTag?: boolean }): string {
	let cleaned = redactPreservingVaultPlaceholders(raw).trim();
	if (!cleaned) return "";
	if (options?.escapeContextTag) {
		cleaned = escapePrecheckContextTag(cleaned);
	}
	if (cleaned.length <= maxChars) return cleaned;
	return `${cleaned.slice(0, maxChars - 16)}\n...[truncated]`;
}

/**
 * Evaluates routine `precheckCommand` / `precheckArgv` stdout + exit code with full backward compatibility:
 * 1. If the last non-empty stdout line is a JSON object with boolean `wakeAgent` (or `wake_agent`):
 *    - `{"wakeAgent": false, "note"?: "..."}` -> 0-token silent skip (never wakes the LLM)
 *    - `{"wakeAgent": true, "context"?: "..."}` (with exitCode === 0) -> wakes LLM and injects
 *      secret-redacted, tag-escaped `context` (capped at 16 KB) directly into the routine prompt.
 * 2. Otherwise falls back to legacy exit-code semantics (`exitCode === 0` wakes agent with stdout).
 */
export function parsePrecheckOutput(
	exitCode: number,
	rawStdout: string,
	options?: { timedOut?: boolean; stdoutTruncated?: boolean },
): PrecheckDecision {
	const rawStdoutTruncated = Boolean(options?.stdoutTruncated) || rawStdout.length >= PRECHECK_MAX_STDOUT_BYTES;
	if (options?.timedOut) {
		return {
			wakeAgent: false,
			mode: "exit-code",
			note: "Precheck timed out.",
			context: null,
			rawStdoutTruncated,
		};
	}

	const lines = rawStdout
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);
	const lastLine = lines[lines.length - 1] ?? "";

	if (lastLine.startsWith("{") && lastLine.endsWith("}")) {
		try {
			const parsed = JSON.parse(lastLine) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const rec = parsed as Record<string, unknown>;
				const wakeVal =
					typeof rec.wakeAgent === "boolean"
						? rec.wakeAgent
						: typeof rec.wake_agent === "boolean"
							? rec.wake_agent
							: null;
				if (wakeVal !== null) {
					const rawNote = typeof rec.note === "string" ? rec.note : null;
					const note = rawNote ? capAndRedact(rawNote, 512) || null : null;
					if (!wakeVal || exitCode !== 0) {
						return {
							wakeAgent: false,
							mode: "json",
							note,
							context: null,
							rawStdoutTruncated,
						};
					}
					const rawContext =
						typeof rec.context === "string"
							? rec.context
							: rec.context !== undefined && rec.context !== null
								? JSON.stringify(rec.context, null, 2)
								: null;
					const context = rawContext
						? capAndRedact(rawContext, PRECHECK_MAX_CONTEXT_CHARS, { escapeContextTag: true }) || null
						: null;
					return {
						wakeAgent: true,
						mode: "json",
						note,
						context,
						rawStdoutTruncated,
					};
				}
			}
		} catch {
			// Fall back to legacy exit-code parsing when last line isn't valid JSON
		}
	}

	if (exitCode !== 0) {
		return {
			wakeAgent: false,
			mode: "exit-code",
			note: null,
			context: null,
			rawStdoutTruncated,
		};
	}

	const context = capAndRedact(rawStdout, PRECHECK_MAX_CONTEXT_CHARS, { escapeContextTag: true }) || null;
	return {
		wakeAgent: true,
		mode: "exit-code",
		note: null,
		context,
		rawStdoutTruncated,
	};
}
