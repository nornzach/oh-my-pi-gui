/**
 * Helpers for `bash.patterns` rules: matching (mirroring Core's anchored,
 * case-sensitive `*`-only glob semantics and env-assignment rules), parsing
 * Core approval prompts (single and compound `&&` breakdowns), quote/heredoc-
 * aware compound splitting, allowlist-based safe pattern suggestions, config
 * layer separation (`provenance.globalValue` vs inherited higher layers), and
 * first-match-wins prepending/upserting.
 */

import type { SettingProvenance } from "../../shared/rpc-types";

export type BashPatternApproval = "allow" | "deny" | "prompt";

export interface BashPatternRule {
	match: string;
	approval: BashPatternApproval;
	env?: string[];
}

export interface BashPatternSuggestion {
	pattern: string;
	kind: "prefix" | "exact";
}

export interface ParsedBashSegment {
	command: string;
	coreStatus?: "allowed" | "prompt" | "critical" | "blocked" | "unknown";
	coreReason?: string;
}

export interface ParsedBashApproval {
	rawCommand: string;
	truncated: boolean;
	segments: ParsedBashSegment[];
	isCompound: boolean;
	/** True when every top-level chain operator is `&&` (eligible for `bash.allowCompoundCommands`). */
	isAndChain: boolean;
	/** True when Core's approval prompt flagged a critical bash pattern. */
	isCritical: boolean;
	/** True when Core's approval prompt flagged a restricted folder. */
	isRestrictedFolder: boolean;
	/** `Reason:` line reported by Core ahead of `Command:`, if any. */
	reason?: string;
	metadataLines: string[];
}

export interface ResolvedBashPatternLayers {
	effectiveRules: BashPatternRule[];
	globalRules: BashPatternRule[];
	/** Higher-layer rules (`project`/`overlay`/`runtime`) taking precedence over global rules. */
	inheritedRules: BashPatternRule[];
	higherLayer?: "runtime" | "overlay" | "project";
	/** True when a higher layer replaced/cleared global rules instead of prepending onto them. */
	globalReplaced: boolean;
}

const VALID_APPROVALS = new Set<string>(["allow", "deny", "prompt"]);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const CORE_ELIDED_RE = /\[…\d+ch elided…\]$/u;
const WILDCARD_ONLY_RE = /^[\s*]+$/u;

/**
 * Explicit allowlist of read-only / lint / test tools whose arguments do not
 * provide arbitrary command execution or destructive file deletion. Only these
 * tools default to a `<tool> *` prefix suggestion; everything else stays exact.
 */
const SAFE_PREFIX_TOOLS = new Set([
	"ls",
	"cat",
	"head",
	"tail",
	"wc",
	"rg",
	"grep",
	"tree",
	"stat",
	"file",
	"diff",
	"which",
	"echo",
	"pwd",
	"realpath",
	"dirname",
	"basename",
	"uname",
	"whoami",
	"id",
	"date",
	"du",
	"df",
	"tsc",
	"vitest",
	"jest",
	"biome",
	"prettier",
	"oxlint",
	"ruff",
	"mypy",
	"pyright",
	"flake8",
	"black",
	"shellcheck",
	"shfmt",
]);

/**
 * Explicit allowlist of safe `(tool, subcommand)` pairs that may suggest
 * `<tool> <subcommand> *`. Leading flags (e.g. `git -C ...`) or any unlisted
 * subcommand (e.g. `git push`, `git config`, `bun run`, `uv run`) never get a
 * wildcard suggestion.
 */
const SAFE_SUBCOMMAND_PREFIXES: Readonly<Record<string, ReadonlySet<string>>> = {
	git: new Set([
		"status",
		"diff",
		"log",
		"show",
		"rev-parse",
		"ls-files",
		"ls-tree",
		"merge-base",
		"describe",
		"blame",
		"shortlog",
		"cat-file",
		"check-ignore",
		"grep",
		"reflog",
		"symbolic-ref",
		"for-each-ref",
		"name-rev",
		"count-objects",
	]),
	bun: new Set(["test"]),
	npm: new Set(["test", "ls", "list", "outdated", "audit", "why", "info", "view"]),
	pnpm: new Set(["test", "ls", "list", "outdated", "audit", "why", "info", "view"]),
	yarn: new Set(["test", "list", "info", "why"]),
	cargo: new Set(["test", "check", "clippy", "fmt", "doc", "metadata", "tree", "verify-project"]),
	go: new Set(["test", "vet", "list", "doc", "version", "fmt"]),
	docker: new Set(["ps", "images", "logs", "inspect", "stats", "version", "info"]),
	podman: new Set(["ps", "images", "logs", "inspect", "stats", "version", "info"]),
	kubectl: new Set(["get", "describe", "logs", "explain", "version", "cluster-info", "top"]),
	jj: new Set(["status", "diff", "log", "show"]),
	brew: new Set(["list", "info", "search", "outdated", "doctor", "deps"]),
	systemctl: new Set(["status", "is-active", "is-enabled", "list-units", "list-timers"]),
	dotnet: new Set(["test", "list"]),
	swift: new Set(["test"]),
	rustup: new Set(["show"]),
	terraform: new Set(["validate", "fmt", "show", "output", "plan"]),
};

/** Shell-state builtins and wrapper commands that Core never auto-approves in `&&` compound chains. */
const STATEFUL_OR_WRAPPER_HEADS = new Set([
	"cd",
	"pushd",
	"popd",
	"export",
	"unset",
	"alias",
	"unalias",
	"source",
	".",
	"set",
	"shopt",
	"umask",
	"eval",
	"exec",
	"builtin",
	"command",
	"sh",
	"bash",
	"zsh",
	"fish",
	"dash",
	"ksh",
	"env",
	"sudo",
	"su",
	"doas",
	"timeout",
	"gtimeout",
	"nice",
	"nohup",
	"setsid",
	"stdbuf",
	"xargs",
]);

const HIGHER_LAYERS = ["runtime", "overlay", "project"] as const;

/** Normalize a `bash.patterns` glob or command the same way Core does. */
export function normalizeBashPattern(value: string): string {
	return value.trim().replace(/\s+/gu, " ");
}

/** True when a pattern consists solely of `*` wildcards and whitespace (would match every simple command). */
export function isWildcardOnlyPattern(pattern: string): boolean {
	const normalized = normalizeBashPattern(pattern);
	return normalized.length > 0 && WILDCARD_ONLY_RE.test(normalized);
}

/** True when a command string carries Core's `[…Nch elided…]` or trailing `…` truncation marker. */
export function isTruncatedPromptCommand(value: string): boolean {
	const trimmed = value.trim();
	return CORE_ELIDED_RE.test(trimmed) || trimmed.endsWith("…");
}

function stripTruncationSuffix(value: string): string {
	const trimmed = value.trim();
	if (CORE_ELIDED_RE.test(trimmed)) return trimmed.replace(CORE_ELIDED_RE, "").trimEnd();
	if (trimmed.endsWith("…")) return trimmed.slice(0, -1).trimEnd();
	return trimmed;
}

/**
 * Anchored, case-sensitive `*`-only glob matching Core `bashApprovalPatternMatches`.
 * Linear time with no regex backtracking.
 */
export function bashPatternMatches(pattern: string, text: string): boolean {
	const normalizedPattern = normalizeBashPattern(pattern);
	const normalizedText = normalizeBashPattern(text);
	if (normalizedPattern.length === 0 || normalizedText.length === 0) return false;
	const parts = normalizedPattern.split("*");
	const head = parts[0] ?? "";
	if (parts.length === 1) return normalizedText === head;
	const tail = parts[parts.length - 1] ?? "";
	const end = normalizedText.length - tail.length;
	if (end < head.length || !normalizedText.startsWith(head) || !normalizedText.endsWith(tail)) return false;
	let pos = head.length;
	for (let i = 1; i < parts.length - 1; i++) {
		const part = parts[i] ?? "";
		if (part.length === 0) continue;
		const index = normalizedText.indexOf(part, pos);
		if (index === -1 || index + part.length > end) return false;
		pos = index + part.length;
	}
	return true;
}

/** Coerce raw `bash.patterns` setting values into typed rules, dropping malformed entries. */
export function parseBashPatternRules(value: unknown): BashPatternRule[] {
	if (!Array.isArray(value)) return [];
	const rules: BashPatternRule[] = [];
	for (const item of value) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const record = item as Record<string, unknown>;
		if (typeof record.match !== "string" || typeof record.approval !== "string") continue;
		const match = normalizeBashPattern(record.match);
		const approval = record.approval.trim().toLowerCase();
		if (match.length === 0 || !VALID_APPROVALS.has(approval)) continue;
		const env = Array.isArray(record.env)
			? record.env
					.filter((entry): entry is string => typeof entry === "string")
					.map(entry => entry.trim())
					.filter(entry => entry.length > 0)
			: [];
		rules.push({
			match,
			approval: approval as BashPatternApproval,
			...(env.length > 0 ? { env } : {}),
		});
	}
	return rules;
}

function sameBashRule(a: BashPatternRule, b: BashPatternRule): boolean {
	if (a.match !== b.match || a.approval !== b.approval) return false;
	const envA = a.env ?? [];
	const envB = b.env ?? [];
	return envA.length === envB.length && envA.every((name, idx) => name === envB[idx]);
}

/**
 * Separate editable global rules (`provenance.globalValue`) from higher-layer
 * (`project`/`overlay`/`runtime`) inherited rules so GUI edits never promote
 * untrusted project rules into operator global config or create duplicates.
 */
export function resolveBashPatternLayers(
	effectiveValue: unknown,
	provenance?: SettingProvenance,
): ResolvedBashPatternLayers {
	const effectiveRules = parseBashPatternRules(effectiveValue);
	const higherLayer = HIGHER_LAYERS.find(layer => provenance?.layers.includes(layer));
	const globalRules = provenance
		? provenance.globalValue !== undefined
			? parseBashPatternRules(provenance.globalValue)
			: []
		: effectiveRules;

	if (!higherLayer) {
		return { effectiveRules, globalRules, inheritedRules: [], globalReplaced: false };
	}

	// `merge: "prepend"` places higher-layer rules ahead of global rules.
	const suffixStart = effectiveRules.length - globalRules.length;
	const suffixMatchesGlobal =
		suffixStart >= 0 && globalRules.every((rule, index) => sameBashRule(effectiveRules[suffixStart + index]!, rule));

	if (suffixMatchesGlobal) {
		return {
			effectiveRules,
			globalRules,
			inheritedRules: effectiveRules.slice(0, suffixStart),
			higherLayer,
			globalReplaced: false,
		};
	}

	return {
		effectiveRules,
		globalRules,
		inheritedRules: effectiveRules,
		higherLayer,
		globalReplaced: true,
	};
}

/**
 * Strip leading `KEY=VALUE` env assignments. When `allowedEnvNames` is passed,
 * every leading assignment must be listed or `undefined` is returned (mirroring
 * Core `withoutLeadingEnvironmentAssignments`). When omitted, strips all leading
 * env assignments (mirroring Core `fallbackBashRestrictionSegments`).
 */
function stripLeadingEnvAssignments(command: string, allowedEnvNames?: readonly string[]): string | undefined {
	const tokens = tokenizeShellWords(command);
	let index = 0;
	while (index < tokens.length) {
		const token = tokens[index] ?? "";
		const eq = token.indexOf("=");
		if (eq <= 0 || !ENV_ASSIGNMENT_RE.test(token)) break;
		if (allowedEnvNames !== undefined) {
			const name = token.slice(0, eq);
			if (!allowedEnvNames.includes(name)) return undefined;
		}
		index++;
	}
	if (index === 0 || index >= tokens.length) return undefined;
	return tokens.slice(index).join(" ");
}

function hasLeadingEnvAssignment(command: string): boolean {
	const first = tokenizeShellWords(command)[0];
	return first !== undefined && ENV_ASSIGNMENT_RE.test(first);
}

/** First-match-wins evaluation against ordered `bash.patterns` rules, mirroring Core allow/restriction semantics. */
export function findMatchingBashRule(
	command: string,
	rules: readonly BashPatternRule[],
	globalAllowedEnvVars: readonly string[] = [],
): BashPatternRule | undefined {
	const normalized = normalizeBashPattern(command);
	if (normalized.length === 0) return undefined;
	const unsafeAllow = hasUnsafeAllowShellSyntax(normalized);
	const startsWithEnv = hasLeadingEnvAssignment(normalized);
	const strippedAnyEnv = startsWithEnv ? stripLeadingEnvAssignments(normalized) : undefined;

	for (const rule of rules) {
		if (rule.approval === "allow") {
			if (unsafeAllow) continue;
			// Mirror Core bash.ts:374-379: an allow rule without an explicit leading env
			// assignment cannot directly match an env-prefixed command unless every
			// leading env var is allowlisted.
			if (!startsWithEnv || hasLeadingEnvAssignment(rule.match)) {
				if (bashPatternMatches(rule.match, normalized)) return rule;
			}
			if (startsWithEnv) {
				const envNames = rule.env?.length ? [...globalAllowedEnvVars, ...rule.env] : globalAllowedEnvVars;
				const stripped = envNames.length > 0 ? stripLeadingEnvAssignments(normalized, envNames) : undefined;
				if (stripped && bashPatternMatches(rule.match, stripped)) return rule;
			}
			continue;
		}
		// `deny` / `prompt` rules match the full command or with leading env stripped.
		if (bashPatternMatches(rule.match, normalized)) return rule;
		if (strippedAnyEnv && bashPatternMatches(rule.match, strippedAnyEnv)) return rule;
	}
	return undefined;
}

/** Quote- and escape-aware word splitter (including `$'...'` ANSI-C strings). */
export function tokenizeShellWords(command: string): string[] {
	const words: string[] = [];
	let current = "";
	let quote: "'" | '"' | "$'" | null = null;
	let escaped = false;
	let parenDepth = 0;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === "$'") {
			current += ch;
			if (ch === "\\") escaped = true;
			else if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			current += ch;
			if (ch === "\\") escaped = true;
			else if (ch === '"') quote = null;
			continue;
		}
		if (ch === "\\") {
			current += ch;
			escaped = true;
			continue;
		}
		if (ch === "$" && command[i + 1] === "'") {
			quote = "$'";
			current += "$'";
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		if (ch === "(") parenDepth++;
		else if (ch === ")" && parenDepth > 0) parenDepth--;
		if (parenDepth === 0 && /\s/u.test(ch)) {
			if (current.length > 0) {
				words.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0) words.push(current);
	return words;
}

/**
 * Split a shell command on top-level compound operators (`&&`, `||`, `;`, `|`,
 * `|&`, `&`, or unquoted newlines), respecting quotes (`'...'`, `"..."`, `$'...'`,
 * `` `...` ``), escapes, redirections (`2>&1`, `&>`, `>|`), comments, heredocs,
 * and subshells. Falls back to a single segment on heredocs or unbalanced syntax.
 */
export function splitCompoundBashCommand(command: string): {
	segments: string[];
	operators: string[];
	isAndOnly: boolean;
} {
	const trimmedWhole = command.trim();
	if (!trimmedWhole) return { segments: [], operators: [], isAndOnly: false };

	const segments: string[] = [];
	const operators: string[] = [];
	let current = "";
	let quote: "'" | '"' | "$'" | "`" | null = null;
	let escaped = false;
	let parenDepth = 0;
	let braceDepth = 0;
	let sawComment = false;
	let sawHeredoc = false;

	const pushCurrent = (operator?: string) => {
		const trimmed = current.trim();
		current = "";
		if (trimmed.length > 0) {
			segments.push(trimmed);
			if (operator) operators.push(operator);
		}
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];

		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (quote === "'") {
			current += ch;
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === "$'") {
			current += ch;
			if (ch === "\\") escaped = true;
			else if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"' || quote === "`") {
			current += ch;
			if (ch === "\\") escaped = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === "\\") {
			// Line continuation `\\\n` joins the line rather than splitting.
			if (next === "\n") {
				current += " ";
				i++;
				continue;
			}
			current += ch;
			escaped = true;
			continue;
		}
		if (ch === "$" && next === "'") {
			quote = "$'";
			current += "$'";
			i++;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === "`") {
			quote = ch;
			current += ch;
			continue;
		}
		// Unquoted `#` at command/word start begins a shell comment to end of line.
		if (ch === "#" && (i === 0 || /[\s;&|()]/u.test(command[i - 1]!))) {
			sawComment = true;
			while (i < command.length && command[i] !== "\n") i++;
			if (i < command.length && command[i] === "\n" && parenDepth === 0 && braceDepth === 0) {
				pushCurrent("\n");
			}
			continue;
		}
		// Heredoc (`<<` but not here-string `<<<`): do not split body lines as commands.
		if (ch === "<" && next === "<" && command[i + 2] !== "<") {
			sawHeredoc = true;
			break;
		}
		if (ch === "(") {
			parenDepth++;
			current += ch;
			continue;
		}
		if (ch === ")" && parenDepth > 0) {
			parenDepth--;
			current += ch;
			continue;
		}
		if (ch === "{") {
			braceDepth++;
			current += ch;
			continue;
		}
		if (ch === "}" && braceDepth > 0) {
			braceDepth--;
			current += ch;
			continue;
		}

		if (parenDepth === 0 && braceDepth === 0) {
			if (ch === "&" && next === "&") {
				pushCurrent("&&");
				i++;
				continue;
			}
			if (ch === "|" && next === "|") {
				pushCurrent("||");
				i++;
				continue;
			}
			if (ch === "|" && next === "&") {
				pushCurrent("|&");
				i++;
				continue;
			}
			if (ch === ";") {
				pushCurrent(";");
				continue;
			}
			if (ch === "|") {
				// Keep clobber redirection `>|` intact.
				if (command[i - 1] === ">") {
					current += ch;
					continue;
				}
				pushCurrent("|");
				continue;
			}
			if (ch === "\n") {
				// Ignore newline immediately after a previous operator (e.g. `cmd1 &&\ncmd2`).
				if (current.trim().length > 0) pushCurrent("\n");
				continue;
			}
			// Keep redirections like `2>&1` and `&>` intact; only split standalone `&`.
			if (ch === "&") {
				const prev = command[i - 1];
				if (prev !== ">" && prev !== "<" && next !== ">") {
					pushCurrent("&");
					continue;
				}
			}
		}

		current += ch;
	}

	// Bail out to one non-compound segment on heredocs or unbalanced quotes/groups.
	if (sawHeredoc || quote !== null || parenDepth !== 0 || braceDepth !== 0) {
		return { segments: [trimmedWhole], operators: [], isAndOnly: false };
	}

	pushCurrent();

	const effectiveOps = operators.slice(0, Math.max(0, segments.length - 1));
	return {
		segments,
		operators: effectiveOps,
		isAndOnly: !sawComment && segments.length > 1 && effectiveOps.length > 0 && effectiveOps.every(op => op === "&&"),
	};
}

/**
 * True when a single command/pattern contains unquoted shell syntax that Core's
 * `bash.patterns` allow-matcher refuses to auto-approve (`|`, `;`, `&`, redirects,
 * subshells, `$VAR`/`$(...)`/backtick expansions, comments, or newlines).
 */
export function hasUnsafeAllowShellSyntax(command: string): boolean {
	let quote: "'" | '"' | "$'" | null = null;
	let escaped = false;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		const next = command[i + 1];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") quote = null;
			continue;
		}
		if (quote === "$'") {
			if (ch === "\\") escaped = true;
			else if (ch === "'") quote = null;
			continue;
		}
		if (quote === '"') {
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === '"') {
				quote = null;
				continue;
			}
			if (ch === "$" || ch === "`") return true;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === "$" && next === "'") {
			quote = "$'";
			i++;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (ch === "\n" || ch === "\r") return true;
		if (
			ch === "|" ||
			ch === ";" ||
			ch === "&" ||
			ch === "<" ||
			ch === ">" ||
			ch === "(" ||
			ch === ")" ||
			ch === "`"
		) {
			return true;
		}
		if (ch === "$") return true;
		if (ch === "#" && (i === 0 || /\s/u.test(command[i - 1]!))) return true;
	}
	return false;
}

/** True when a command starts with a shell-state builtin or command wrapper ineligible for compound auto-allow. */
export function isStatefulOrWrapperCommand(command: string): boolean {
	const tokens = tokenizeShellWords(normalizeBashPattern(command));
	let index = 0;
	while (index < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[index] ?? "")) index++;
	const head = tokens[index];
	if (!head) return false;
	return STATEFUL_OR_WRAPPER_HEADS.has(commandHeadBasename(head));
}

const CORE_COMPOUND_HEAD_RE = /^\s{2}([✓?])\s([\s\S]*)$/;
const CORE_COMPOUND_TAIL_RE = /^(.*?)\s+\((allowed: [\s\S]+|prompt: [\s\S]+|critical pattern|requires approval)\)\s*$/s;

function parseCoreCompoundRows(lines: readonly string[]): ParsedBashSegment[] | null {
	const rawRows: Array<{ marker: string; text: string }> = [];
	for (const line of lines) {
		const head = CORE_COMPOUND_HEAD_RE.exec(line);
		if (head) {
			rawRows.push({ marker: head[1] ?? "?", text: head[2] ?? "" });
		} else if (rawRows.length > 0) {
			rawRows[rawRows.length - 1]!.text += `\n${line}`;
		} else if (line.trim().length > 0) {
			return null;
		}
	}
	if (rawRows.length === 0) return null;

	const parsed: ParsedBashSegment[] = [];
	for (const row of rawRows) {
		const match = CORE_COMPOUND_TAIL_RE.exec(row.text);
		if (!match) return null;
		const command = (match[1] ?? "").trim();
		const reason = (match[2] ?? "").trim();
		let coreStatus: ParsedBashSegment["coreStatus"] = "unknown";
		if (row.marker === "✓" || reason.startsWith("allowed:")) coreStatus = "allowed";
		else if (reason === "critical pattern") coreStatus = "critical";
		else if (reason.startsWith("prompt:") || reason === "requires approval") coreStatus = "prompt";
		parsed.push({ command, coreStatus, coreReason: reason });
	}
	return parsed;
}

function fullCommandMatchesPreview(fullCommand: string, previewCommand: string): boolean {
	const normFull = normalizeBashPattern(fullCommand);
	const normPreview = normalizeBashPattern(previewCommand);
	if (!normPreview) return true;
	if (!isTruncatedPromptCommand(normPreview)) return normFull === normPreview;
	const prefix = normalizeBashPattern(stripTruncationSuffix(normPreview));
	return prefix.length > 0 && normFull.startsWith(prefix);
}

/**
 * Parse a bash approval dialog body (and optional untruncated `arguments.command`
 * from the owning tab's live tools store) into structured command segments.
 */
export function parseBashApprovalPrompt(body: string, fullCommand?: string): ParsedBashApproval {
	const lines = body.split("\n");
	const metadataLines: string[] = [];
	let reason: string | undefined;
	let commandHeaderIndex = -1;
	let commandInlineText = "";

	for (let i = 0; i < lines.length; i++) {
		const trimmed = (lines[i] ?? "").trim();
		if (/^Command:/i.test(trimmed)) {
			commandHeaderIndex = i;
			commandInlineText = trimmed.slice("Command:".length).trim();
			break;
		}
		if (trimmed.length > 0) {
			metadataLines.push(trimmed);
			if (/^Reason:/i.test(trimmed)) {
				reason = trimmed.slice("Reason:".length).trim();
			}
		}
	}

	const isCritical = Boolean(reason && /critical/i.test(reason));
	const isRestrictedFolder = Boolean(reason && /restricted folder/i.test(reason));
	const afterHeaderLines = commandHeaderIndex >= 0 ? lines.slice(commandHeaderIndex + 1) : [];
	const trimmedFull = fullCommand?.trim();

	// Core only emits compound breakdown rows when the `Command:` header line has no inline command text.
	if (commandHeaderIndex >= 0 && commandInlineText.length === 0 && afterHeaderLines.length > 0) {
		const coreRows = parseCoreCompoundRows(afterHeaderLines);
		if (coreRows && coreRows.length > 0) {
			const fullSplit = trimmedFull ? splitCompoundBashCommand(trimmedFull) : null;
			const canUpgrade =
				fullSplit !== null &&
				fullSplit.segments.length === coreRows.length &&
				coreRows.every((row, idx) => fullCommandMatchesPreview(fullSplit.segments[idx] ?? "", row.command));
			const segments = coreRows.map((row, index) => ({
				...row,
				command: canUpgrade ? (fullSplit.segments[index] ?? row.command) : row.command,
			}));
			const rawCommand = canUpgrade && trimmedFull ? trimmedFull : segments.map(seg => seg.command).join(" && ");
			const truncated = !canUpgrade && segments.some(seg => isTruncatedPromptCommand(seg.command));
			return {
				rawCommand,
				truncated,
				segments,
				isCompound: segments.length > 1,
				isAndChain: canUpgrade && fullSplit ? fullSplit.isAndOnly : segments.length > 1,
				isCritical: isCritical || segments.some(seg => seg.coreStatus === "critical"),
				isRestrictedFolder,
				reason,
				metadataLines,
			};
		}
	}

	const extractedBodyCommand =
		commandHeaderIndex >= 0
			? [commandInlineText, ...afterHeaderLines]
					.filter((line, idx) => idx > 0 || line.length > 0)
					.join("\n")
					.trim()
			: body.trim();

	const useFull = Boolean(trimmedFull && fullCommandMatchesPreview(trimmedFull, extractedBodyCommand));
	const rawCommand = useFull && trimmedFull ? trimmedFull : extractedBodyCommand;
	const truncated = !useFull && isTruncatedPromptCommand(rawCommand);

	if (!rawCommand) {
		return {
			rawCommand: "",
			truncated: false,
			segments: [],
			isCompound: false,
			isAndChain: false,
			isCritical,
			isRestrictedFolder,
			reason,
			metadataLines,
		};
	}

	const split = splitCompoundBashCommand(rawCommand);
	if (split.segments.length > 1) {
		return {
			rawCommand,
			truncated,
			segments: split.segments.map(command => ({ command })),
			isCompound: true,
			isAndChain: split.isAndOnly,
			isCritical,
			isRestrictedFolder,
			reason,
			metadataLines,
		};
	}

	return {
		rawCommand,
		truncated,
		segments: [{ command: rawCommand }],
		isCompound: false,
		isAndChain: false,
		isCritical,
		isRestrictedFolder,
		reason,
		metadataLines,
	};
}

/** Normalize executable basename identically to Core `commandBasename` (handles `/` & `\`, `.exe`, case). */
function commandHeadBasename(token: string): string {
	const cleaned = token.replace(/^['"]|['"]$/g, "");
	const sep = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
	const base = (sep >= 0 ? cleaned.slice(sep + 1) : cleaned).toLowerCase();
	return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

function isSimpleSubcommandToken(token: string): boolean {
	if (!token || token.startsWith("-")) return false;
	if (token.includes("/") || token.includes("\\") || token.includes("=") || token.includes("*")) return false;
	if (/^['"`$]/.test(token)) return false;
	return /^[A-Za-z0-9][A-Za-z0-9:._-]*$/u.test(token);
}

/**
 * Suggest safe `bash.patterns` globs for one command segment using an explicit
 * allowlist of safe tools and `(tool, subcommand)` pairs. Unlisted commands,
 * wrappers, destructive subcommands, and commands with leading flags stay
 * exact-match only (never falling through to `<tool> *`).
 */
export function suggestBashPatterns(command: string): BashPatternSuggestion[] {
	const rawNormalized = normalizeBashPattern(command);
	if (!rawNormalized) return [];
	const truncated = isTruncatedPromptCommand(rawNormalized);
	const normalized = truncated ? normalizeBashPattern(stripTruncationSuffix(rawNormalized)) : rawNormalized;
	if (!normalized) return [];

	const suggestions: BashPatternSuggestion[] = [];
	const seen = new Set<string>();
	const add = (pattern: string, kind: BashPatternSuggestion["kind"]) => {
		const norm = normalizeBashPattern(pattern);
		if (!norm || seen.has(norm)) return;
		seen.add(norm);
		suggestions.push({ pattern: norm, kind });
	};

	const tokens = tokenizeShellWords(normalized);
	if (tokens.length === 0) {
		if (!truncated) add(normalized, "exact");
		return suggestions;
	}

	const first = tokens[0] ?? "";
	// Commands starting with KEY=VALUE env assignments or unsafe shell syntax stay exact-only (unless truncated).
	if (ENV_ASSIGNMENT_RE.test(first) || hasUnsafeAllowShellSyntax(normalized)) {
		if (!truncated) add(normalized, "exact");
		return suggestions;
	}

	const head = commandHeadBasename(first);
	const second = tokens[1] ?? "";
	const safeSubcommands = SAFE_SUBCOMMAND_PREFIXES[head];
	if (safeSubcommands && tokens.length >= 2 && isSimpleSubcommandToken(second) && safeSubcommands.has(second)) {
		const prefix = `${first} ${second} *`;
		if (truncated) {
			add(prefix, "prefix");
			add(`${normalized}*`, "prefix");
		} else if (tokens.length > 2) {
			add(prefix, "prefix");
			add(normalized, "exact");
		} else {
			add(normalized, "exact");
			add(prefix, "prefix");
		}
		return suggestions;
	}

	if (SAFE_PREFIX_TOOLS.has(head)) {
		const prefix = `${first} *`;
		if (truncated) {
			add(prefix, "prefix");
			add(`${normalized}*`, "prefix");
		} else if (tokens.length > 1) {
			add(prefix, "prefix");
			add(normalized, "exact");
		} else {
			add(normalized, "exact");
			add(prefix, "prefix");
		}
		return suggestions;
	}

	// Unlisted / potentially destructive commands: exact match only (never synthesize a broken truncated exact rule).
	if (!truncated) add(normalized, "exact");
	return suggestions;
}

/**
 * Prepend new or updated rules ahead of `existing` (first-match-wins),
 * deduplicating by normalized `match` while preserving existing `env` lists
 * when an update does not supply a new one.
 */
export function upsertBashPatternRules(
	existing: readonly BashPatternRule[],
	additions: readonly BashPatternRule[],
): BashPatternRule[] {
	const existingByMatch = new Map<string, BashPatternRule>();
	for (const rule of existing) {
		const match = normalizeBashPattern(rule.match);
		if (match && !existingByMatch.has(match)) existingByMatch.set(match, rule);
	}

	const dedupedAdditions: BashPatternRule[] = [];
	const additionIndexByMatch = new Map<string, number>();
	for (const raw of additions) {
		const match = normalizeBashPattern(raw.match);
		if (!match) continue;
		const env = raw.env?.length ? raw.env : existingByMatch.get(match)?.env;
		const normalizedRule: BashPatternRule = {
			match,
			approval: raw.approval,
			...(env && env.length > 0 ? { env } : {}),
		};
		const priorIndex = additionIndexByMatch.get(match);
		if (priorIndex !== undefined) {
			dedupedAdditions[priorIndex] = normalizedRule;
		} else {
			additionIndexByMatch.set(match, dedupedAdditions.length);
			dedupedAdditions.push(normalizedRule);
		}
	}

	const replaced = new Set(dedupedAdditions.map(rule => rule.match));
	const kept = existing.filter(rule => !replaced.has(normalizeBashPattern(rule.match)));
	return [...dedupedAdditions, ...kept];
}
