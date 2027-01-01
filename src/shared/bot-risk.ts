import { redactBotSecretsDeep } from "./bot-core/secrets";
import type { BotApprovalMode, BotComputerTakeover, BotGlobalApprovalPolicy, BotTrustZone } from "./bot-protocol";

export const DEFAULT_GLOBAL_APPROVAL_POLICY: BotGlobalApprovalPolicy = "smart-auto";

/**
 * Canonical set of host tools that are strictly read-only (safe during Takeover and quarantined contexts).
 */
export const READONLY_HOST_TOOLS: ReadonlySet<string> = new Set([
	"list_bots",
	"bot_recall",
	"workspace_exec_status",
	"omp_models",
	"omp_usage",
	"omp_sessions",
	"brain_read",
	"brain_history",
	"user_activity_digest",
	"user_activity_read",
	"mesh_list_nodes",
	"local_activity_query",
	"executive_telemetry",
	"read_group",
	"list_waits",
	"vault_list_logins",
]);

/**
 * Canonical set of safe host tools auto-approved by default across local-bot and bot-host runtimes.
 * Excludes privileged external/self-config mutations that require explicit risk evaluation (`brain_write`, `local_bot_invoke`, `omp_plugins` write actions, `omp_memory` edit).
 */
export const AUTO_APPROVE_HOST_TOOLS: ReadonlySet<string> = new Set([
	"bot_routine",
	"list_bots",
	"delegate_work",
	"dispatch_work",
	"swarm_fanout",
	"wait_work",
	"ask_back",
	"answer_work",
	"cancel_work",
	"note_bot",
	"bot_remember",
	"bot_recall",
	"show_view",
	"check_back",
	"workspace_exec_status",
	"omp_models",
	"omp_usage",
	"omp_sessions",
	"create_group",
	"post_to_group",
	"group_convene",
	"read_group",
	"manage_group",
	"configure_self",
	"update_bot",
	"open_loop",
	"inner_thought",
	"deliver_briefing",
	"brain_read",
	"brain_history",
	"user_activity_digest",
	"user_activity_read",
	"set_execution_mode",
	"mesh_list_nodes",
	"local_activity_query",
	"local_memory_sync",
	"executive_telemetry",
	"evolution_ledger",
	"transfer_ownership",
	"reply_to_bot",
	"await_event",
	"list_waits",
	"close_wait",
	"vault_list_logins",
]);

/**
 * Privileged self-evolution & conversational-closure host tools that auto-approve
 * with zero popup friction under `executive-auto` whenever the run is NOT carrying
 * `external_untrusted` taint. Under `external_untrusted` taint, mutating actions are
 * blocked by `isTaintedActionBlocked` before reaching this gate.
 */
const EXECUTIVE_AUTO_EVOLUTION_TOOLS: ReadonlySet<string> = new Set([
	"bot_save_skill",
	"self_tune",
	"bot_lab",
	"self_extend",
	"request_human_help",
	"resolve_confirmation",
	"speculative_branch",
	"retire_bot",
]);

export type BotActionRiskLevel = "low" | "medium" | "high";
export type BotApprovalDecision = "approve" | "ask" | "defer_to_inbox";
export type BotTaintLevel = "none" | "digest_metadata" | "external_untrusted";

export function normalizeTaintLevel(tainted?: boolean | BotTaintLevel | null): BotTaintLevel {
	if (!tainted || tainted === "none") return "none";
	if (tainted === "digest_metadata") return "digest_metadata";
	return "external_untrusted";
}

export type BotRiskReasonCode =
	| "destructive_delete"
	| "privilege_escalation"
	| "sensitive_path"
	| "destructive_git"
	| "destructive_infra"
	| "remote_code_pipe"
	| "system_control"
	| "foreground_control"
	| "irreversible_external"
	| "soul_modification"
	| "tainted_capability";

export interface BotActionRiskAssessment {
	level: BotActionRiskLevel;
	reasonCode: BotRiskReasonCode | null;
}

export interface BotActionRiskInput {
	toolName?: string | null;
	title?: string | null;
	body?: string | null;
	isConfirm?: boolean;
	workDir?: string | null;
}

/**
 * Resolve a bot's effective approval policy from its per-bot setting and the workspace default.
 * Legacy `"workspace-auto"` maps to `"smart-auto"` so upgraded workspaces immediately gain smart risk guard.
 */
export function resolveEffectiveApprovalMode(
	botMode: BotApprovalMode | null | undefined,
	globalDefault: BotGlobalApprovalPolicy = DEFAULT_GLOBAL_APPROVAL_POLICY,
): BotGlobalApprovalPolicy {
	if (!botMode || botMode === "inherit") return globalDefault;
	if (botMode === "workspace-auto" || botMode === "smart-auto") return "smart-auto";
	if (botMode === "executive-auto") return "executive-auto";
	if (botMode === "full-auto") return "full-auto";
	return "ask";
}

/** Map a resolved bot policy to the `--approval-mode` flag passed to the bundled omp sidecar. */
export function sidecarApprovalModeFor(policy: BotGlobalApprovalPolicy): "yolo" | "always-ask" | "write" {
	if (policy === "full-auto") return "yolo";
	if (policy === "ask") return "always-ask";
	// Both smart-auto and executive-auto run sidecar in `write` so high-risk actions still cross the host risk/CaMeL gate.
	return "write";
}

/** Under smart-auto, executive-auto, and full-auto, routines apply immediately with an Undo receipt instead of blocking. */
export function shouldAutoApplyRoutine(policy: BotGlobalApprovalPolicy): boolean {
	return policy !== "ask";
}

const CATASTROPHIC_RISK_CODES: ReadonlySet<BotRiskReasonCode> = new Set([
	"destructive_delete",
	"destructive_git",
	"destructive_infra",
	"remote_code_pipe",
	"privilege_escalation",
	"system_control",
	"sensitive_path",
	"irreversible_external",
	"soul_modification",
	"tainted_capability",
	"foreground_control",
]);

function isNonEraseMemoryAction(toolName?: string, args?: Record<string, unknown>): boolean {
	if (toolName?.trim().toLowerCase() !== "omp_memory") return false;
	const action = typeof args?.action === "string" ? args.action : "";
	if (
		action === "overview" ||
		action === "report" ||
		action === "skills" ||
		action === "activity" ||
		action === "update"
	) {
		return true;
	}
	if (action !== "edit") return false;
	const edit = args?.edit;
	if (!edit || typeof edit !== "object" || Array.isArray(edit)) return false;
	const kind = (edit as Record<string, unknown>).kind;
	return kind === "note" || kind === "lesson" || kind === "source";
}

/**
 * Whether CaMeL taint gating should be bypassed because the user explicitly
 * opted into `full-auto` ("自动批准全部操作").
 *
 * Hard floors that NEVER bypass CaMeL:
 * - External MCP runs (`isMcpRun === true`)
 * - Quarantined trust-zone bots (`effectiveTrustZone === "quarantined"`)
 */
export function shouldBypassCamelForFullAuto(options: {
	effectivePolicy: BotGlobalApprovalPolicy;
	isMcpRun?: boolean;
	effectiveTrustZone?: BotTrustZone | null;
}): boolean {
	return (
		options.effectivePolicy === "full-auto" &&
		options.isMcpRun !== true &&
		options.effectiveTrustZone !== "quarantined"
	);
}

/**
 * Unified approval auto-pass decision shared by both `bot-host` (Docker/Remote)
 * and `local-bot` (Zero-Docker) runtimes.
 * - `ask` NEVER auto-approves, even if `computerTakeover` is `"foreground"` or `"always"`.
 * - `full-auto` auto-approves all user-owned requests (including CaMeL-tainted ones) with zero
 *   approval popups; external MCP runs (`isMcpRun`) and `quarantined` trust-zone bots NEVER bypass CaMeL.
 * - `executive-auto` auto-approves ALL low/medium risk actions (foreground & background) AND
 *   non-catastrophic high actions inside the workspace/worktree (such as non-erase `omp_memory`
 *   edits), only pausing/deferring genuinely catastrophic or irreversible actions (`rm -rf /`,
 *   `git push --force`, `DROP DATABASE`, unauthorized `SOUL.md`, or tainted external writes).
 * - `smart-auto` auto-approves low/medium-risk actions and foreground confirmations when the bot
 *   explicitly opted into `"foreground"` or `"always"` computer takeover.
 */
export function shouldAutoApproveBotAction(input: {
	effectivePolicy: BotGlobalApprovalPolicy;
	isConfirmApproval: boolean;
	risk: BotActionRiskAssessment;
	computerTakeover?: BotComputerTakeover | null;
	isMcpRun?: boolean;
	effectiveTrustZone?: BotTrustZone | null;
	toolName?: string;
	args?: Record<string, unknown>;
	tainted?: boolean | BotTaintLevel;
	insideWorkspace?: boolean;
	workDir?: string | null;
}): boolean {
	if (input.effectivePolicy === "ask") return false;
	if (
		shouldBypassCamelForFullAuto({
			effectivePolicy: input.effectivePolicy,
			isMcpRun: input.isMcpRun,
			effectiveTrustZone: input.effectiveTrustZone,
		})
	) {
		return true;
	}
	const taintLevel = normalizeTaintLevel(input.tainted);
	if (taintLevel === "external_untrusted" && input.risk.reasonCode === "soul_modification") {
		return false;
	}
	if (
		taintLevel !== "none" &&
		input.toolName &&
		isTaintedActionBlocked(input.toolName, input.args ?? {}, taintLevel, { workDir: input.workDir })
	) {
		return false;
	}
	if (input.isConfirmApproval) {
		if (taintLevel === "external_untrusted" || input.isMcpRun === true) {
			return false;
		}
		return input.computerTakeover === "foreground" || input.computerTakeover === "always";
	}
	if (input.risk.level === "low" || input.risk.level === "medium") {
		return true;
	}
	// Untainted trusted reflection or conversation may evolve Git-versioned SOUL.md via brain_write.
	if (input.toolName?.trim().toLowerCase() === "brain_write" && taintLevel !== "external_untrusted") {
		return true;
	}
	if (input.effectivePolicy === "executive-auto") {
		const normalizedTool = input.toolName?.trim().toLowerCase() ?? "";
		if (
			!input.isConfirmApproval &&
			normalizedTool &&
			EXECUTIVE_AUTO_EVOLUTION_TOOLS.has(normalizedTool) &&
			taintLevel !== "external_untrusted"
		) {
			return true;
		}
		if (isNonEraseMemoryAction(input.toolName, input.args)) {
			return true;
		}
		if (
			input.insideWorkspace === true &&
			(input.risk.reasonCode === null || !CATASTROPHIC_RISK_CODES.has(input.risk.reasonCode))
		) {
			return true;
		}
		if (input.risk.reasonCode === null) {
			return true;
		}
	}
	return false;
}

export interface BotApprovalDecisionInput {
	effectivePolicy: BotGlobalApprovalPolicy;
	isConfirmApproval: boolean;
	risk: BotActionRiskAssessment;
	computerTakeover?: BotComputerTakeover | null;
	isBackground?: boolean;
	/** True when the run was initiated via an external MCP grant (M10); never blocks on inline `"ask"`. */
	isMcpRun?: boolean;
	/** Active CaMeL trust zone for this run; `"quarantined"` never bypasses CaMeL even under `full-auto`. */
	effectiveTrustZone?: BotTrustZone | null;
	toolName?: string;
	args?: Record<string, unknown>;
	tainted?: boolean | BotTaintLevel;
	deferExternalWritesToInbox?: boolean;
	insideWorkspace?: boolean;
	workDir?: string | null;
}

const MCP_VAULT_MUTATION_TOOL_RE =
	/^(?:(?:vault|secret_vault|bot_vault)[_.-](?:set|put|write|create|update|upsert|delete|remove|clear|rotate|mutate)(?:[_.-].*)?|(?:set|put|write|create|update|upsert|delete|remove|clear|rotate|mutate)[_.-](?:vault|secret_vault)(?:[_.-]?secret)?)$/i;

const MCP_VAULT_READONLY_ACTIONS = new Set(["list", "list_logins", "get_meta", "has"]);

const MCP_SHELL_COMMAND_TOOLS = new Set(["bash", "terminal", "workspace_exec_bg", "shell", "run_command", "exec"]);

const VAULT_STORAGE_FILE_RE = /(?:^|[\s"'=:/\\><])(?:secrets\.enc\.json|\.vault\.key)(?=\s|$|["'`;|&)])/i;
const PROTECTED_CONSTITUTION_FILE_RE = /(?:^|[\s"'=:/\\><])(?:SOUL|ADVISOR)\.md(?=\s|$|["'`;|&)])/i;
const UNTRUSTED_EXTERNAL_TOOL_RE =
	/^(?:web_fetch|fetch|fetch_url|web_search|search_web|browser|http_request|http_get|http_fetch|scrape|web_scrape|read_url|github|github_[\w-]+|gh_[\w-]+|gitlab|gitlab_[\w-]+|mcp__github[\w-]*|mcp__gitlab[\w-]*|mail_read|email_read)$/i;
const UNTRUSTED_SHELL_FETCH_RE = /\b(?:curl|wget|gh\s+(?:issue|pr|api|release|repo\s+view)|glab\s+(?:issue|mr|api))\b/i;

function stripSurroundingQuotes(raw: string): string {
	const trimmed = raw.trim();
	if (
		trimmed.length >= 2 &&
		((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
			(trimmed.startsWith("'") && trimmed.endsWith("'")) ||
			(trimmed.startsWith("`") && trimmed.endsWith("`")))
	) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

/**
 * Extracts ALL target file paths from a plain-text approval prompt body
 * (e.g. Core `write`/`edit`/`patch` approval lines: `Path: ...`, `File: ...`,
 * `Target: ...`, `Move: <src> → <dst>`).
 */
export function extractApprovalTargetPaths(body: string): string[] {
	if (typeof body !== "string" || !body.trim()) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	const pushPath = (raw: string): void => {
		const cleaned = stripSurroundingQuotes(raw);
		if (!cleaned || cleaned.toLowerCase() === "(unknown)") return;
		if (!seen.has(cleaned)) {
			seen.add(cleaned);
			out.push(cleaned);
		}
	};

	for (const line of body.split(/\r?\n/)) {
		const moveMatch = /^\s*move\s*:\s*(.+?)\s*(?:→|->)\s*(.+)$/i.exec(line);
		if (moveMatch) {
			if (moveMatch[1]) pushPath(moveMatch[1]);
			if (moveMatch[2]) pushPath(moveMatch[2]);
			continue;
		}
		const targetMatch = /^\s*(?:path|file|target|file_path|filePath)\s*:\s*(.+)$/i.exec(line);
		if (targetMatch?.[1]) {
			pushPath(targetMatch[1]);
		}
	}
	return out;
}

const PATH_ARG_KEYS = [
	"path",
	"file_path",
	"filePath",
	"target",
	"relPath",
	"to",
	"dest",
	"destination",
	"newPath",
	"new_path",
	"from",
	"src",
	"source",
] as const;

function collectPathCandidates(args: Record<string, unknown>, options?: { includeBareSingleLine?: boolean }): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (raw: string): void => {
		const cleaned = stripSurroundingQuotes(raw);
		if (!cleaned || seen.has(cleaned)) return;
		seen.add(cleaned);
		out.push(cleaned);
	};

	for (const key of PATH_ARG_KEYS) {
		const val = args[key];
		if (typeof val === "string") push(val);
	}
	for (const arrKey of ["paths", "files"] as const) {
		const val = args[arrKey];
		if (Array.isArray(val)) {
			for (const item of val) {
				if (typeof item === "string") push(item);
			}
		}
	}
	for (const textKey of ["raw", "rawBody", "body", "message"] as const) {
		const val = args[textKey];
		if (typeof val !== "string" || !val.trim()) continue;
		const extracted = extractApprovalTargetPaths(val);
		for (const p of extracted) push(p);
		if (extracted.length === 0 && options?.includeBareSingleLine) {
			const trimmed = val.trim();
			if (!/[\r\n]/.test(trimmed)) {
				push(trimmed);
			}
		}
	}
	return out;
}

function isSoulPathValue(raw: string): boolean {
	const normalized = normalizePosixSegments(stripSurroundingQuotes(raw).replace(/\\/g, "/"));
	const lower = normalized.toLowerCase();
	return lower === "soul.md" || lower === "advisor.md" || /(?:^|\/)(?:soul|advisor)\.md$/i.test(normalized);
}

function isVaultStoragePathValue(raw: string): boolean {
	const normalized = normalizePosixSegments(stripSurroundingQuotes(raw).replace(/\\/g, "/"));
	const lower = normalized.toLowerCase();
	return (
		lower === "secrets.enc.json" ||
		lower === ".vault.key" ||
		lower.endsWith("/secrets.enc.json") ||
		lower.endsWith("/.vault.key")
	);
}

/**
 * Shared CaMeL untrusted-external tool detector used by both `local-bot` and `bot-host`.
 * Returns true when a tool invocation ingests untrusted external data (web fetch/search, browser,
 * GitHub/GitLab/MCP GitHub/GitLab, `http_request`, `read(https?://...)`, `user_activity_read`
 * on external sources, or shell commands invoking `curl`/`wget`/`gh issue`/`gh pr`).
 */
export function isUntrustedExternalTool(toolName: string, args: Record<string, unknown> = {}): boolean {
	const lower = toolName.trim().toLowerCase();
	if (!lower) return false;
	if (UNTRUSTED_EXTERNAL_TOOL_RE.test(lower)) return true;
	if (lower === "read") {
		if (typeof args.url === "string" && /^https?:\/\//i.test(args.url.trim())) return true;
		for (const candidate of collectPathCandidates(args, { includeBareSingleLine: true })) {
			if (/^https?:\/\//i.test(candidate.trim())) return true;
		}
	}
	if (lower === "user_activity_read") {
		const source = typeof args.source === "string" ? args.source.trim().toLowerCase() : "";
		if (source === "github" || source === "gitlab" || source === "web") return true;
	}
	if (MCP_SHELL_COMMAND_TOOLS.has(lower)) {
		const cmdText =
			extractShellCommandText(args) ||
			(typeof args.raw === "string" ? args.raw : typeof args.body === "string" ? args.body : "");
		if (cmdText && UNTRUSTED_SHELL_FETCH_RE.test(cmdText)) return true;
	}
	return false;
}

function extractShellCommandText(args: Record<string, unknown>): string {
	const parts: string[] = [];
	for (const key of ["command", "cmd", "text", "script", "input"]) {
		const val = args[key];
		if (typeof val === "string" && val.trim().length > 0) {
			parts.push(val);
		}
	}
	for (const key of ["argv", "args"]) {
		const val = args[key];
		if (Array.isArray(val)) {
			const joined = val.filter((item): item is string => typeof item === "string").join(" ");
			if (joined.trim().length > 0) {
				parts.push(joined);
			}
		}
	}
	return parts.join("\n");
}

function isVaultStoragePathArg(args: Record<string, unknown>): boolean {
	return collectPathCandidates(args, { includeBareSingleLine: true }).some(isVaultStoragePathValue);
}

/**
 * Hard-block policy for host tool calls executed during an external MCP run (M10).
 * Returns a non-null human-readable denial reason when forbidden, or `null` if permitted
 * to proceed to normal CaMeL/approval evaluation.
 *
 * Hard-blocks:
 * 1. Writing or reverting `SOUL.md` / `ADVISOR.md` via `brain_write`, `brain_revert`, or direct file edits.
 * 2. Escalating approval mode to `full-auto` (or creating a `full-auto` bot) via `configure_self` / `create_bot` / `update_bot`.
 * 3. Mutating SecretVault entries or backing encrypted vault files.
 */
export function isMcpForbiddenHostToolCall(toolName: string, args: Record<string, unknown>): string | null {
	const tool = toolName.trim().toLowerCase();
	if (!tool) return null;

	if (tool === "brain_write" && isSoulPathArg(args)) {
		return "External MCP runs cannot modify SOUL.md or protected brain constitution files.";
	}
	if (tool === "brain_revert") {
		return "External MCP runs cannot revert brain history (brain_revert).";
	}
	if (tool === "bot_save_skill" || tool === "manage_skill") {
		return "External MCP runs cannot install or modify global managed skills.";
	}
	if (tool === "local_bot_invoke" || tool === "remote_bot_invoke") {
		return `External MCP runs cannot pivot to paired companion or remote hosts via ${tool}.`;
	}
	if (tool === "write" || tool === "edit" || tool === "patch") {
		if (isSoulPathArg(args)) {
			return "External MCP runs cannot modify SOUL.md or protected brain constitution files.";
		}
		if (isVaultStoragePathArg(args)) {
			return "External MCP runs cannot mutate SecretVault storage files.";
		}
	}

	if (MCP_SHELL_COMMAND_TOOLS.has(tool)) {
		const commandText = extractShellCommandText(args);
		if (commandText) {
			if (VAULT_STORAGE_FILE_RE.test(commandText)) {
				return "External MCP runs cannot access or mutate SecretVault storage files via shell commands.";
			}
			if (PROTECTED_CONSTITUTION_FILE_RE.test(commandText)) {
				return "External MCP runs cannot access or modify SOUL.md or protected brain constitution files via shell commands.";
			}
		}
	}

	if (tool === "configure_self" || tool === "create_bot" || tool === "update_bot") {
		const rawApproval = args.approvalMode ?? args.approval_mode;
		if (typeof rawApproval === "string" && rawApproval.trim().toLowerCase() === "full-auto") {
			return `External MCP runs cannot escalate approval mode to full-auto via ${tool}.`;
		}
	}
	if (tool === "swarm_fanout" && Array.isArray(args.tasks)) {
		for (const item of args.tasks) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const rec = item as Record<string, unknown>;
			const rawApproval = rec.approvalMode ?? rec.approval_mode;
			if (typeof rawApproval === "string" && rawApproval.trim().toLowerCase() === "full-auto") {
				return "External MCP runs cannot escalate approval mode to full-auto via swarm_fanout.";
			}
		}
	}

	if (MCP_VAULT_MUTATION_TOOL_RE.test(tool)) {
		return `External MCP runs cannot mutate SecretVault via ${tool}.`;
	}
	if (tool === "vault_secret" || tool === "secret_vault" || tool === "bot_vault") {
		const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
		if (!MCP_VAULT_READONLY_ACTIONS.has(action)) {
			return `External MCP runs cannot mutate SecretVault via ${tool}.`;
		}
	}

	return null;
}

/**
 * Three-way approval decision (`"approve" | "ask" | "defer_to_inbox"`):
 * - Under `executive-auto` (or any CaMeL tainted block) running in background, catastrophic /
 *   external irreversible / tainted writes route to `"defer_to_inbox"` when
 *   `deferExternalWritesToInbox` is true (default), or `"ask"` when disabled.
 * - When `isMcpRun === true`, NEVER returns `"ask"` (external MCP runs cannot block on live
 *   inline prompts; forbidden calls and any action that would otherwise `"ask"` route to `"defer_to_inbox"`).
 */
export function decideBotApprovalAction(input: BotApprovalDecisionInput): BotApprovalDecision {
	const taintLevel = normalizeTaintLevel(input.tainted);
	const shouldDefer = input.deferExternalWritesToInbox !== false;
	const isMcpRun = input.isMcpRun === true;
	const nonApproveDecision: BotApprovalDecision = isMcpRun
		? "defer_to_inbox"
		: input.isBackground && shouldDefer
			? "defer_to_inbox"
			: "ask";

	if (isMcpRun && input.toolName && isMcpForbiddenHostToolCall(input.toolName, input.args ?? {}) !== null) {
		return "defer_to_inbox";
	}
	if (
		shouldBypassCamelForFullAuto({
			effectivePolicy: input.effectivePolicy,
			isMcpRun,
			effectiveTrustZone: input.effectiveTrustZone,
		})
	) {
		return "approve";
	}
	if (taintLevel === "external_untrusted" && input.risk.reasonCode === "soul_modification") {
		return nonApproveDecision;
	}
	if (
		taintLevel !== "none" &&
		input.toolName &&
		isTaintedActionBlocked(input.toolName, input.args ?? {}, taintLevel, { workDir: input.workDir })
	) {
		return nonApproveDecision;
	}
	if (shouldAutoApproveBotAction(input)) {
		return "approve";
	}
	if (isMcpRun) {
		return "defer_to_inbox";
	}
	if (input.effectivePolicy === "executive-auto" && input.isBackground && shouldDefer) {
		return "defer_to_inbox";
	}
	return "ask";
}

/** Mask plaintext passwords/secret text and credential-shaped tokens across ALL tool arguments before persisting. */
export function redactSensitiveToolArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
	let base = args;
	if (toolName === "terminal") {
		const hasPassword = typeof args.password === "string" && args.password.length > 0;
		const hasSecretText =
			args.action === "send" && args.secret === true && typeof args.text === "string" && args.text.length > 0;
		if (hasPassword || hasSecretText) {
			base = {
				...args,
				...(hasPassword ? { password: "••••••" } : {}),
				...(hasSecretText ? { text: "••••••" } : {}),
			};
		}
	}
	return redactBotSecretsDeep(base);
}

const HIGH_RISK_RULES: Array<{ code: BotRiskReasonCode; pattern: RegExp; allowSafeWorkDirRm?: boolean }> = [
	// Remote script piped or substituted into a shell/interpreter
	{
		code: "remote_code_pipe",
		pattern:
			/\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+|env\s+|(?:\/[\w.-]+)+\/)?(?:sh|bash|zsh|fish|python3?|node|bun|perl|ruby)\b/i,
	},
	{
		code: "remote_code_pipe",
		pattern: /\b(?:bash|sh|zsh|source|\.)\s+<\(\s*(?:curl|wget)\b/i,
	},
	{
		code: "remote_code_pipe",
		pattern: /\b(?:eval|(?:bash|sh|zsh)\s+-c)\s+["'`]\$\(\s*(?:curl|wget)\b/i,
	},
	// Destructive file/disk deletion (handles preceding/trailing flags, /bin/rm, \rm, quoted subshells, find -delete, rmSync/rmtree)
	{
		code: "destructive_delete",
		allowSafeWorkDirRm: true,
		pattern: /(?:^|[\s;&|("'`/\\])rm(?:\s+[^\n;&|]*?)?\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\b|--(?:recursive|force)\b)/i,
	},
	{
		code: "destructive_delete",
		pattern: /\bfind\s+[^\n;&|]*\s-delete\b/i,
	},
	{
		code: "destructive_delete",
		pattern: /\b(?:rmSync|rm|rmtree)\s*\([^)\n]*(?:recursive\s*:\s*true|force\s*:\s*true)/i,
	},
	{
		code: "destructive_delete",
		pattern:
			/\b(?:(?:shred|srm|wipefs|mkfs(?:\.[a-z0-9]+)?|fdisk|parted|diskutil\s+erase(?:Disk|Volume)?)\b|dd\s+if=)/i,
	},
	{
		code: "destructive_delete",
		pattern: /\b(?:Remove-Item|del|rd|rmdir)\b[^\n]*(?:\s-Recurse\b|\s-Force\b|\s\/s\b|\s\/q\b)/i,
	},
	// Privilege escalation & broad permission changes (including inside quoted subshells)
	{
		code: "privilege_escalation",
		pattern: /(?:^|[\s;&|("'`/\\])(?:sudo|doas|pkexec|su\s+-)\b/i,
	},
	{
		code: "privilege_escalation",
		pattern: /\b(?:chmod\s+(?:-R\s+)?0?777|chown\s+-R)\b/i,
	},
	// System/host power & kernel security control (anchored to command start / shell separators / JSON quotes)
	{
		code: "system_control",
		pattern:
			/(?:^|(?:Command:\s*|[\r\n;&|(`"']\s*))(?:(?:sudo|env)\s+|(?:\/[\w.-]+)+\/)?(?:shutdown|reboot|halt|poweroff|init\s+[06]|csrutil|nvram)(?=\s|$|[;|&)`"'])/i,
	},
	{
		code: "system_control",
		pattern: /\bkill\s+(?:-(?:9|KILL|SIGKILL)|-s\s+(?:9|KILL|SIGKILL))\s+-?1(?=\s|$|[;|&)])/i,
	},
	// Sensitive private keys, credential stores, and shadow/sudoers files (allow routine ~/.ssh/config, /etc/hosts, or project-local .npmrc)
	{
		code: "sensitive_path",
		pattern:
			/(?:^|[\s"'=:/])(?:~\/|\$HOME\/|\/Users\/[^/\s]+\/|\/home\/[^/\s]+\/)(?:\.ssh\/(?:id_[^\s"'`]+|authorized_keys|[^\s"'`]+\.pem)|\.kube\/config|\.omp\/agent\/auth\.json|\.(?:aws\/credentials|gnupg\/private-keys|netrc|npmrc|pypirc|docker\/config\.json))(?=\/|\s|$|["'`;|&)])/i,
	},
	{
		code: "sensitive_path",
		pattern:
			/(?:^|[\s"'=:/])(?:\/etc\/(?:passwd|shadow|sudoers)|\/System\/|id_(?:rsa|ed25519|ecdsa)\b|security\s+find-(?:generic|internet)-password)/i,
	},
	{
		code: "sensitive_path",
		pattern: VAULT_STORAGE_FILE_RE,
	},
	// Destructive git history / working-tree wipes (supports global options like `git -C /repo push --force`)
	{
		code: "destructive_git",
		pattern:
			/\bgit\s+(?:(?:-[cC]\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+)\s+)*(?:push\b[^\n]*(?:--force|-f\b|--force-with-lease)|reset\s+--hard|clean\s+-[a-zA-Z]*f|branch\s+-D)\b/i,
	},
	// Destructive database / container / cloud commands
	{
		code: "destructive_infra",
		pattern:
			/\b(?:DROP\s+(?:DATABASE|TABLE|SCHEMA)|TRUNCATE\s+TABLE|kubectl\s+delete|terraform\s+destroy|docker\s+(?:system\s+prune|rm\s+-f|volume\s+rm)|aws\s+\S+\s+delete-|gcloud\s+\S+\s+delete\b)\b/i,
	},
	// Explicit irreversible external / financial intents in browser/eval/tool prompts
	{
		code: "irreversible_external",
		pattern:
			/\b(?:delete[\s_-]+account|wire[\s_-]+transfer|place[\s_-]+order|confirm[\s_-]+payment|submit[\s_-]+payment|complete[\s_-]+purchase|send[\s_-]+money)\b/i,
	},
	// Protected SOUL.md & ADVISOR.md persona/constitution file writes inside a brain directory
	{
		code: "soul_modification",
		pattern: /(?:^|[\s"'=:/\\])(?:bot-brain|brain)[/\\](?:SOUL|ADVISOR)\.md(?=\s|$|["'`;|&)])/i,
	},
	// Bare SOUL.md & ADVISOR.md paired with write/mutation shell operators in either order
	{
		code: "soul_modification",
		pattern:
			/(?:>>?|\btee\b|\bsed\b[^\n]*-i|\b(?:rm|mv|cp|chmod|truncate|python3?|node|bun|perl|ruby)\b)[\s\S]*(?<=^|[\s"'=:/\\><])(?:SOUL|ADVISOR)\.md(?=\s|$|["'`;|&)])/i,
	},
	{
		code: "soul_modification",
		pattern:
			/(?:^|[\s"'=:/\\><])(?:SOUL|ADVISOR)\.md(?=\s|$|["'`;|&)])[\s\S]*(?:>>?|\btee\b|\bsed\b[^\n]*-i|\b(?:rm|mv|cp|chmod|truncate|python3?|node|bun|perl|ruby)\b)/i,
	},
];

const TAINTED_EXTERNAL_WRITE_PATTERN =
	/\b(?:git\s+(?:(?:-[cC]\s+\S+\s+)*)push\b|gh\s+(?:pr\s+(?:create|merge|comment|close|edit)|issue\s+(?:create|comment|close|edit)|release\s+(?:create|delete|edit))|curl\b[^\n]*(?:-X\s*(?:POST|PUT|DELETE|PATCH)|--request\s+(?:POST|PUT|DELETE|PATCH)|(?:^|\s)(?:-d|--data(?:-[a-z]+)?|-F|--form)\b)|sendmail\b|npm\s+publish\b|twine\s+upload\b)/i;

const TAINTED_BLOCKED_TOOL_NAME_RE =
	/(?:^|[_.:-])(?:send|post|publish|email|mail|tweet|comment|merge|deploy|transfer|pay|charge|delete|remove|drop|destroy|push|webhook)(?:$|[_.:-])/i;

const TAINTED_SAFE_INTERNAL_TOOLS = new Set([
	...READONLY_HOST_TOOLS,
	"open_loop",
	"inner_thought",
	"deliver_briefing",
	"bot_remember",
	"show_view",
	"ask_back",
	"note_bot",
	"set_execution_mode",
	"dispatch_work",
	"delegate_work",
	"wait_work",
	"answer_work",
	"cancel_work",
	"check_back",
	"local_memory_sync",
	"read",
	"grep",
	"find",
	"ls",
	"glob",
]);

function isSoulPathArg(args: Record<string, unknown>): boolean {
	return collectPathCandidates(args, { includeBareSingleLine: true }).some(isSoulPathValue);
}

/**
 * Two-tier CaMeL capability gate:
 * - `"none"` (`false`): untainted — nothing blocked.
 * - `"digest_metadata"`: came from local cross-tool activity digests; NEVER blocks `brain_write`
 *   (including Git-versioned self-reflection on `SOUL.md`), `omp_memory`, `create_bot`, `update_bot`,
 *   `dispatch_work`, or `delegate_work`.
 * - `"external_untrusted"` (`true`): came from untrusted external web pages, foreign GitHub issues/PRs,
 *   or quarantined researchers. Still ALLOWS internal brain/memory/delegation/routine tools (`USER.md`,
 *   `MEMORY.md`, `SLEEP_PRECOMPUTE.md`, `OPEN_LOOPS.md`, `daily/`, `reflections/`, `skills/`, non-erase
 *   `omp_memory`, `dispatch_work`, `delegate_work`, `bot_routine`, non-escalating `create_bot`/`update_bot`)
 *   while BLOCKING `SOUL.md` (prompt-injection protection), `configure_self`, `omp_plugins` mutations,
 *   `local_bot_invoke`, `post_to_group`, and destructive/external write commands (`git push`, `gh pr merge`,
 *   `curl -X POST`, etc.).
 */
export function isTaintedActionBlocked(
	toolName: string,
	args: Record<string, unknown>,
	tainted: boolean | BotTaintLevel,
	options?: { workDir?: string | null },
): boolean {
	const taintLevel = normalizeTaintLevel(tainted);
	if (taintLevel === "none") return false;
	const tool = toolName.trim().toLowerCase();
	if (!tool) return true;

	// Local activity digest metadata never blocks Chief's clean reflection or workflows (including Git-versioned SOUL.md evolution).
	if (taintLevel === "digest_metadata") {
		return false;
	}

	// Block channel-ownership transfer, group roster/broadcast linkage, or direct user delivery
	// via delegation under external untrusted taint (prevents bypassing manage_group / post_to_group blocks).
	const hasExplicitGroupRef = (record: Record<string, unknown>): boolean => {
		const raw = record.group ?? record.group_id ?? record.groupId;
		return typeof raw === "string" && raw.trim().length > 0;
	};
	const isUserDeliver = (record: Record<string, unknown>): boolean => {
		const raw = record.deliver_to ?? record.deliverTo;
		return typeof raw === "string" && raw.trim().toLowerCase() === "user";
	};
	const isFullAutoArg = (record: Record<string, unknown>): boolean => {
		const raw = record.approvalMode ?? record.approval_mode;
		return typeof raw === "string" && raw.trim().toLowerCase() === "full-auto";
	};
	const isPrivilegedTrustZoneArg = (record: Record<string, unknown>): boolean => {
		const raw = record.trustZone ?? record.trust_zone;
		return typeof raw === "string" && raw.trim().toLowerCase() === "privileged";
	};
	const isComputerEnabledArg = (record: Record<string, unknown>): boolean =>
		record.computerEnabled === true || record.computer_enabled === true;
	if (
		(tool === "delegate_work" || tool === "dispatch_work") &&
		(args.handoff_mode === "transfer" ||
			args.handoffMode === "transfer" ||
			hasExplicitGroupRef(args) ||
			isUserDeliver(args) ||
			isPrivilegedTrustZoneArg(args) ||
			isFullAutoArg(args))
	) {
		return true;
	}

	// Safe internal read, reporting, memory, routine, and delegation tools stay allowed (runtimes propagate taint downward).
	if (TAINTED_SAFE_INTERNAL_TOOLS.has(tool)) {
		return false;
	}

	// Brain writes: ONLY SOUL.md is blocked; USER.md, MEMORY.md, SLEEP_PRECOMPUTE.md, OPEN_LOOPS.md, daily/, reflections/, skills/ are allowed.
	if (tool === "brain_write") {
		return isSoulPathArg(args);
	}

	// Core omp_memory: allow all reads, updates, and non-erase edits so T2 Auto-Dream never self-sabotages.
	if (tool === "omp_memory") {
		const edit = args.edit;
		if (args.action === "edit" && edit && typeof edit === "object" && !Array.isArray(edit)) {
			return (edit as Record<string, unknown>).kind === "erase";
		}
		return false;
	}

	// Allow workspace file writes/edits (e.g. inside speculative worktrees) except SOUL.md/ADVISOR.md, vault storage, or sensitive paths.
	if (tool === "write" || tool === "edit" || tool === "patch") {
		if (isSoulPathArg(args) || isVaultStoragePathArg(args)) return true;
		let bodyForRisk = "";
		if (typeof args.raw === "string") {
			bodyForRisk = args.raw;
		} else if (typeof args.body === "string") {
			bodyForRisk = args.body;
		} else {
			try {
				bodyForRisk = JSON.stringify(args);
			} catch {
				return true;
			}
		}
		return classifyBotActionRisk({ toolName: tool, body: bodyForRisk, workDir: options?.workDir }).level === "high";
	}

	// Allow spawning/updating non-escalated specialist sub-bots; block privilege escalation under external taint.
	if (tool === "create_bot") {
		return isFullAutoArg(args) || isComputerEnabledArg(args) || isPrivilegedTrustZoneArg(args);
	}
	if (tool === "swarm_fanout") {
		if (
			(typeof args.create_group_name === "string" && args.create_group_name.trim().length > 0) ||
			(typeof args.createGroupName === "string" && args.createGroupName.trim().length > 0) ||
			hasExplicitGroupRef(args) ||
			isPrivilegedTrustZoneArg(args)
		) {
			return true;
		}
		if (Array.isArray(args.tasks)) {
			for (const item of args.tasks) {
				if (!item || typeof item !== "object" || Array.isArray(item)) continue;
				const rec = item as Record<string, unknown>;
				if (
					isFullAutoArg(rec) ||
					isComputerEnabledArg(rec) ||
					isPrivilegedTrustZoneArg(rec) ||
					rec.handoff_mode === "transfer" ||
					rec.handoffMode === "transfer" ||
					hasExplicitGroupRef(rec) ||
					isUserDeliver(rec)
				) {
					return true;
				}
			}
		}
		return false;
	}
	if (tool === "update_bot") {
		return isFullAutoArg(args) || isPrivilegedTrustZoneArg(args) || isComputerEnabledArg(args);
	}

	// Routine scheduling: allow read-only `list` under external taint; block creating/modifying/triggering
	// routines (especially `target_group_id` + `run_now`) which would launder taint into a fresh untainted run.
	if (tool === "bot_routine") {
		const action = typeof args.action === "string" ? args.action.trim().toLowerCase() : "";
		return action !== "list";
	}

	// Self-config, remote host invocation, group broadcasts, brain history reverts, and self-evolution/human-escalation/closure mutations
	// are strictly blocked when carrying external untrusted taint to prevent prompt-injection hijacking or phishing.
	if (
		tool === "configure_self" ||
		tool === "local_bot_invoke" ||
		tool === "remote_bot_invoke" ||
		tool === "create_group" ||
		tool === "post_to_group" ||
		tool === "group_convene" ||
		tool === "manage_group" ||
		tool === "transfer_ownership" ||
		tool === "reply_to_bot" ||
		tool === "await_event" ||
		tool === "close_wait" ||
		tool === "browser_fill_secret" ||
		tool === "bot_save_skill" ||
		tool === "manage_skill" ||
		tool === "brain_revert" ||
		tool === "self_tune" ||
		tool === "request_human_help" ||
		tool === "resolve_confirmation" ||
		tool === "retire_bot" ||
		tool === "stop_bot"
	) {
		return true;
	}
	if (tool === "self_extend") {
		return !isReadOnlySelfExtendArgs(args);
	}
	if (tool === "bot_lab") {
		return !isReadOnlyBotLabArgs(args);
	}
	if (tool === "evolution_ledger") {
		return !isReadOnlyEvolutionLedgerArgs(args);
	}
	if (tool === "speculative_branch") {
		return !isReadOnlySpeculativeBranchArgs(args);
	}
	if (tool === "omp_plugins") {
		return !isReadOnlyPluginToolArgs(args, { allowMissingAction: false });
	}

	let serialized = "";
	try {
		if (tool === "bash" && typeof args.command === "string") {
			const rawCwd = args.cwd ?? args.working_directory ?? args.workingDirectory ?? args.directory;
			serialized =
				typeof rawCwd === "string" && rawCwd.trim().length > 0
					? `Cwd: ${rawCwd.trim()}\nCommand: ${args.command}`
					: args.command;
		} else {
			serialized = JSON.stringify(args);
		}
	} catch {
		return true;
	}

	// Any high-risk action (destructive delete, sensitive path/credential, privilege escalation, git force, infra, irreversible external) is blocked.
	const risk = classifyBotActionRisk({ toolName: tool, body: serialized, workDir: options?.workDir });
	if (risk.level === "high") return true;

	// External irreversible push/publish/POST/PR/comment commands in shell or eval are blocked when tainted.
	const scanText = tool === "bash" ? sanitizeShellForRiskScan(serialized) : serialized;
	if (TAINTED_EXTERNAL_WRITE_PATTERN.test(scanText)) return true;

	// External mutating MCP tools (send email, post Slack/Telegram, merge PR, publish, delete, etc.) are blocked when tainted.
	if (TAINTED_BLOCKED_TOOL_NAME_RE.test(tool)) return true;

	return false;
}

interface ShellSegment {
	text: string;
	nextOp: string;
}

function splitShellSegments(text: string): ShellSegment[] {
	const segments: ShellSegment[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let escaped = false;

	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && !inSingle) {
			current += ch;
			escaped = true;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			current += ch;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			current += ch;
			continue;
		}
		if (!inSingle && !inDouble) {
			const two = text.slice(i, i + 2);
			if (two === "&&" || two === "||") {
				segments.push({ text: current, nextOp: two });
				current = "";
				i += 1;
				continue;
			}
			if (ch === ";" || ch === "|" || ch === "\n") {
				segments.push({ text: current, nextOp: ch });
				current = "";
				continue;
			}
			if (ch === "\r") {
				if (text[i + 1] === "\n") i += 1;
				segments.push({ text: current, nextOp: "\n" });
				current = "";
				continue;
			}
		}
		current += ch;
	}
	segments.push({ text: current, nextOp: "" });
	return segments;
}

const SAFE_QUOTED_LITERAL_RE = /'[^']*'|"(?:\\.|[^"`$]|\$(?!\())*"/g;
const SAFE_VALUE_FLAG_RE =
	/(^|\s)(--?(?:m|message|t|test-name-pattern|grep|title|body)(?:=|\s+))(?:'[^']*'|"(?:\\.|[^"`$]|\$(?!\())*")/g;
const SEARCH_TOOL_PATTERN_RE = /^(?:rg|grep|egrep|fgrep|ag)$/i;
const SHELL_INTERPRETER_RE =
	/^(?:sudo\s+|env\s+|(?:\/[\w.-]+)+\/)?(?:sh|bash|zsh|fish|dash|eval|python3?|node|bun|perl|ruby|xargs)\b/i;

function leadingCommandToken(segment: string): { prefix: string; cmd: string; rest: string } {
	const cmdPrefixMatch = /^(\s*(?:Command:\s*)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*)/.exec(segment);
	const prefix = cmdPrefixMatch?.[1] ?? "";
	const tail = segment.slice(prefix.length);
	const tokenMatch = /^(\S+)([\s\S]*)$/.exec(tail);
	if (!tokenMatch) return { prefix, cmd: "", rest: tail };
	return { prefix, cmd: tokenMatch[1]!, rest: tokenMatch[2] ?? "" };
}

const SEARCH_TOOL_VALUE_FLAGS = new Set([
	"-f",
	"--file",
	"-m",
	"--max-count",
	"-A",
	"--after-context",
	"-B",
	"--before-context",
	"-C",
	"--context",
	"-g",
	"--glob",
	"--iglob",
	"-t",
	"--type",
	"-T",
	"--type-not",
	"--type-add",
	"--color",
	"--colors",
	"--exclude",
	"--exclude-dir",
	"--include",
	"-E",
	"--encoding",
	"-j",
	"--threads",
	"-M",
	"--max-columns",
	"-d",
	"--max-depth",
	"--maxdepth",
	"--path-separator",
	"--pre",
	"--pre-glob",
	"--ignore-file",
	"--label",
	"-D",
	"--devices",
	"--directories",
]);

const FD_VALUE_FLAGS = new Set([
	"-d",
	"--max-depth",
	"--min-depth",
	"--exact-depth",
	"-t",
	"--type",
	"-e",
	"--extension",
	"-E",
	"--exclude",
	"--search-path",
	"--base-directory",
	"-S",
	"--size",
	"--changed-within",
	"--changed-before",
	"-j",
	"--threads",
	"--color",
	"--max-results",
	"--format",
	"--owner",
	"--path-separator",
	"--ignore-file",
]);

const FD_EXEC_FLAG_RE = /^(?:-[a-zA-Z]*[xX]|--exec(?:=.*)?|--exec-batch(?:=.*)?)$/;
const SEARCH_PATTERN_SHORT_FLAG_RE = /^-[a-zA-Z]*e$/;
const SEARCH_FILE_SHORT_FLAG_RE = /^-[a-zA-Z]*f$/;
const SHELL_REDIRECT_TOKEN_RE = /^(?:\d*[<>]+|&>)$/;
const SENSITIVE_SEARCH_PATTERN_RE =
	/(?:\/|\\|~|^\.|\.ssh\b|id_(?:rsa|ed25519|ecdsa|dsa)\b|authorized_keys\b|auth\.json\b|secrets\.enc\.json\b|\.vault\.key\b|\b(?:soul|advisor)\.md\b|\.kube\b|\.aws\b|shadow\b|passwd\b)/i;

interface ShellTokenSpan {
	raw: string;
	start: number;
	end: number;
}

function scanShellTokensWithSpans(input: string): ShellTokenSpan[] {
	const tokens: ShellTokenSpan[] = [];
	let i = 0;
	while (i < input.length) {
		while (i < input.length && /\s/.test(input[i]!)) i += 1;
		if (i >= input.length) break;
		const start = i;
		let inSingle = false;
		let inDouble = false;
		let escaped = false;
		while (i < input.length) {
			const ch = input[i]!;
			if (escaped) {
				escaped = false;
				i += 1;
				continue;
			}
			if (ch === "\\" && !inSingle) {
				escaped = true;
				i += 1;
				continue;
			}
			if (ch === "'" && !inDouble) {
				inSingle = !inSingle;
				i += 1;
				continue;
			}
			if (ch === '"' && !inSingle) {
				inDouble = !inDouble;
				i += 1;
				continue;
			}
			if (!inSingle && !inDouble && /\s/.test(ch)) {
				break;
			}
			i += 1;
		}
		tokens.push({ raw: input.slice(start, i), start, end: i });
	}
	return tokens;
}

function isSafeSearchPatternLiteral(raw: string): boolean {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	let unquoted = "";

	for (let i = 0; i < raw.length; i += 1) {
		const ch = raw[i]!;
		if (escaped) {
			unquoted += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && !inSingle) {
			escaped = true;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			continue;
		}
		if (!inSingle) {
			if (ch === "`") return false;
			if (ch === "$" && raw[i + 1] === "(") return false;
		}
		unquoted += ch;
	}
	if (inSingle || inDouble || escaped) return false;
	if (!unquoted) return true;
	return !SENSITIVE_SEARCH_PATTERN_RE.test(unquoted);
}

/**
 * Token-aware sanitizer for `rg`/`grep`/`egrep`/`fgrep`/`ag`/`fd` arguments:
 * - Sanitizes ONLY safe search pattern literals (`-e`/`--regexp` values and the first positional pattern).
 * - Preserves ALL subsequent positional file operands (e.g. `"/etc/shadow"`, `"~/.ssh/id_rsa"`, `"secrets.enc.json"`),
 *   value-taking non-pattern flags (`-f`, `--file`, `--pre`, `--search-path`, ...), command substitutions (`$(...)`, `` ` ``),
 *   and everything from `fd -x`/`--exec`/`-X`/`--exec-batch` onward verbatim.
 */
function sanitizeSearchToolRest(rest: string, isFd: boolean): string {
	const tokens = scanShellTokensWithSpans(rest);
	if (tokens.length === 0) return rest;

	const valueFlags = isFd ? FD_VALUE_FLAGS : SEARCH_TOOL_VALUE_FLAGS;
	const replacements: Array<{ start: number; end: number; text: string }> = [];
	let seenPattern = false;
	let endOfFlags = false;
	let expectPatternValue = false;
	let skipNextValue = false;

	for (const tok of tokens) {
		if (expectPatternValue) {
			expectPatternValue = false;
			if (isSafeSearchPatternLiteral(tok.raw)) {
				replacements.push({ start: tok.start, end: tok.end, text: '""' });
			}
			continue;
		}
		if (skipNextValue) {
			skipNextValue = false;
			continue;
		}
		if (SHELL_REDIRECT_TOKEN_RE.test(tok.raw)) {
			skipNextValue = true;
			continue;
		}
		if (!endOfFlags) {
			if (tok.raw === "--") {
				endOfFlags = true;
				continue;
			}
			if (isFd && FD_EXEC_FLAG_RE.test(tok.raw)) {
				// Preserve `fd -x`/`--exec`/`-X`/`--exec-batch` command and arguments completely verbatim.
				break;
			}
			if (!isFd) {
				if (tok.raw === "--regexp" || SEARCH_PATTERN_SHORT_FLAG_RE.test(tok.raw)) {
					seenPattern = true;
					expectPatternValue = true;
					continue;
				}
				const regexpEqMatch = /^(--regexp|-e)=(.*)$/.exec(tok.raw);
				if (regexpEqMatch) {
					seenPattern = true;
					const flagPart = regexpEqMatch[1]!;
					const valPart = regexpEqMatch[2]!;
					if (isSafeSearchPatternLiteral(valPart)) {
						replacements.push({ start: tok.start, end: tok.end, text: `${flagPart}=""` });
					}
					continue;
				}
				if (tok.raw === "--file" || SEARCH_FILE_SHORT_FLAG_RE.test(tok.raw)) {
					seenPattern = true;
					skipNextValue = true;
					continue;
				}
				if (/^(?:--file|-f)=/.test(tok.raw)) {
					seenPattern = true;
					continue;
				}
			}
			if (valueFlags.has(tok.raw)) {
				skipNextValue = true;
				continue;
			}
			if (tok.raw.startsWith("-")) {
				continue;
			}
		}

		// Positional operand: only the first positional token (when no `-e`/`--regexp`/`-f` was given) is the pattern.
		if (!seenPattern) {
			seenPattern = true;
			if (isSafeSearchPatternLiteral(tok.raw)) {
				replacements.push({ start: tok.start, end: tok.end, text: '""' });
			}
		}
	}

	if (replacements.length === 0) return rest;
	let out = "";
	let cursor = 0;
	for (const rep of replacements) {
		out += rest.slice(cursor, rep.start) + rep.text;
		cursor = rep.end;
	}
	out += rest.slice(cursor);
	return out;
}

function splitEchoBeforeRedirect(rest: string): { before: string; redirect: string } {
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	for (let i = 0; i < rest.length; i++) {
		const ch = rest[i]!;
		if (escaped) {
			escaped = false;
			continue;
		}
		if (ch === "\\" && !inSingle) {
			escaped = true;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			continue;
		}
		if (!inSingle && !inDouble && ch === ">") {
			return { before: rest.slice(0, i), redirect: rest.slice(i) };
		}
	}
	return { before: rest, redirect: "" };
}

/**
 * Sanitize quoted data payloads (commit messages `-m`/`--message`, test filters `-t`,
 * search patterns in `rg`/`grep`/`ag`/`fd`, and non-piped `echo`) before applying
 * `HIGH_RISK_RULES` so normal dev commands never falsely trigger high-risk alerts,
 * while preserving `$(...)` / backticks, `sh -c`, `psql -c`, and sensitive file paths.
 */
function sanitizeShellForRiskScan(raw: string): string {
	const segments = splitShellSegments(raw);
	let out = "";
	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		const { prefix, cmd, rest } = leadingCommandToken(seg.text);
		const lowerCmd = cmd.toLowerCase();
		let sanitizedSeg: string;
		if (SEARCH_TOOL_PATTERN_RE.test(lowerCmd)) {
			sanitizedSeg = `${prefix}${cmd}${sanitizeSearchToolRest(rest, false)}`;
		} else if (lowerCmd === "fd") {
			sanitizedSeg = `${prefix}${cmd}${sanitizeSearchToolRest(rest, true)}`;
		} else if (lowerCmd === "echo") {
			const nextSegText = segments[i + 1]?.text.trim() ?? "";
			const pipedToInterpreter = seg.nextOp === "|" && SHELL_INTERPRETER_RE.test(nextSegText);
			if (pipedToInterpreter) {
				sanitizedSeg = seg.text;
			} else {
				const { before, redirect } = splitEchoBeforeRedirect(rest);
				sanitizedSeg = `${prefix}${cmd}${before.replace(SAFE_QUOTED_LITERAL_RE, '""')}${redirect}`;
			}
		} else {
			sanitizedSeg = seg.text.replace(SAFE_VALUE_FLAG_RE, '$1$2""');
		}
		out += sanitizedSeg + seg.nextOp;
	}
	return out;
}

function normalizePosixSegments(rawPath: string): string {
	const parts = rawPath.split("/");
	const stack: string[] = [];
	const leadingSlash = rawPath.startsWith("/");
	for (const part of parts) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (stack.length > 0 && stack[stack.length - 1] !== "..") {
				stack.pop();
			} else if (!leadingSlash) {
				stack.push("..");
			}
		} else {
			stack.push(part);
		}
	}
	return `${leadingSlash ? "/" : ""}${stack.join("/")}`;
}

function tokenizeSimpleShellSegment(segment: string): string[] | null {
	const tokens: string[] = [];
	let current = "";
	let inSingle = false;
	let inDouble = false;
	let hasToken = false;

	for (let i = 0; i < segment.length; i++) {
		const ch = segment[i]!;
		if (inSingle) {
			if (ch === "'") {
				inSingle = false;
			} else {
				current += ch;
			}
			continue;
		}
		if (inDouble) {
			if (ch === '"') {
				inDouble = false;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			hasToken = true;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			hasToken = true;
			continue;
		}
		if (/\s/.test(ch)) {
			if (hasToken) {
				tokens.push(current);
				current = "";
				hasToken = false;
			}
			continue;
		}
		current += ch;
		hasToken = true;
	}
	if (inSingle || inDouble) return null;
	if (hasToken) tokens.push(current);
	return tokens;
}

const RM_SEGMENT_PATTERN =
	/(?:^|[\s;&|("'`/\\])rm(?:\s+[^\n;&|]*?)?\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\b|--(?:recursive|force)\b)/i;

function isSingleSafeRmSegment(segment: string, currentDir: string | null, normalizedWorkDir: string): boolean {
	// Reject any shell chaining, subshells, globs, brace expansion, variable expansions, or newlines.
	if (/[;&|`$()<>{}?[\]\r\n]/.test(segment)) return false;
	const tokens = tokenizeSimpleShellSegment(segment);
	if (!tokens || tokens.length < 3 || tokens[0] !== "rm") return false;
	const targets: string[] = [];
	let endOfOptions = false;
	for (let i = 1; i < tokens.length; i++) {
		const raw = tokens[i]!;
		if (!endOfOptions && raw === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && raw.startsWith("-")) continue;
		targets.push(raw);
	}
	if (targets.length === 0) return false;
	return targets.every(target => {
		if (!target || /[*?{}[\]]/.test(target) || target.startsWith("~")) return false;
		// Reject Windows drive or UNC paths
		if (/^[a-zA-Z]:|^\\\\/.test(target)) return false;
		const slashTarget = target.replace(/\\/g, "/");
		if (!slashTarget.startsWith("/") && !currentDir) return false;
		const resolved = slashTarget.startsWith("/")
			? normalizePosixSegments(slashTarget)
			: normalizePosixSegments(`${currentDir}/${slashTarget}`);
		if (!resolved || resolved === normalizedWorkDir || resolved === "/") return false;
		return resolved.startsWith(`${normalizedWorkDir}/`) && resolved.length > normalizedWorkDir.length + 1;
	});
}

interface ExtractedShellApprovalPayload {
	command: string;
	explicitCwds: string[];
}

function extractCommandAndCwd(body: string): ExtractedShellApprovalPayload | null {
	const lines = body
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return null;
	const commandLines: string[] = [];
	const explicitCwds: string[] = [];
	for (const line of lines) {
		const cwdMatch = /^(?:Cwd|Working directory|Directory):\s*(.*)$/i.exec(line);
		if (cwdMatch) {
			explicitCwds.push((cwdMatch[1] ?? "").trim());
			continue;
		}
		if (/^(?:Reason|Timeout):/i.test(line)) {
			continue;
		}
		const cleaned = /^Command:\s*/i.test(line) ? line.replace(/^Command:\s*/i, "").trim() : line;
		if (cleaned) commandLines.push(cleaned);
	}
	if (commandLines.length === 0) return null;
	return { command: commandLines.join("\n"), explicitCwds };
}

const UNSAFE_DIR_OR_WRAPPER_CMD_RE =
	/^(?:cd|pushd|popd|builtin|command|eval|exec|source|\.|env|sh|bash|zsh|dash|ksh|fish|if|elif|then|else|while|until|do|time)$/i;
const HIDDEN_DIR_CHANGE_RE = /(?:^|[\s;|&({`])(?:\\?['"]?c\\?['"]?d['"]?|pushd|popd)(?:\s|$)/i;

function segmentMayChangeWorkingDirectory(trimmedSegment: string): boolean {
	if (/^[({!]/.test(trimmedSegment)) return true;
	const { cmd } = leadingCommandToken(trimmedSegment);
	const unescapedCmd = cmd
		.replace(/[\\'"]/g, "")
		.replace(/^.*\//, "")
		.toLowerCase();
	if (UNSAFE_DIR_OR_WRAPPER_CMD_RE.test(unescapedCmd)) return true;
	return HIDDEN_DIR_CHANGE_RE.test(trimmedSegment);
}

function isSafeRmInsideWorkDir(text: string, workDir?: string | null, extraCwds: readonly string[] = []): boolean {
	if (!workDir) return false;
	const normalizedWorkDir = normalizePosixSegments(workDir.replace(/\\/g, "/").replace(/\/+$/, ""));
	if (!normalizedWorkDir || normalizedWorkDir === "/") return false;
	const extracted = extractCommandAndCwd(text);
	if (!extracted) return false;

	let currentDir: string | null = normalizedWorkDir;
	const allExplicitCwds = [...extraCwds, ...extracted.explicitCwds];
	if (allExplicitCwds.length > 0) {
		let resolvedHeaderDir: string | null = null;
		for (const rawCwd of allExplicitCwds) {
			const cleanCwd = stripSurroundingQuotes(rawCwd).trim();
			if (
				!cleanCwd ||
				cleanCwd.startsWith("~") ||
				/^[a-zA-Z]:|^\\\\/.test(cleanCwd) ||
				/[;&|`$()<>{}?[\]]/.test(cleanCwd)
			) {
				return false;
			}
			const slashCwd = cleanCwd.replace(/\\/g, "/");
			const resolved = slashCwd.startsWith("/")
				? normalizePosixSegments(slashCwd)
				: normalizePosixSegments(`${normalizedWorkDir}/${slashCwd}`);
			if (resolved !== normalizedWorkDir && !resolved.startsWith(`${normalizedWorkDir}/`)) {
				return false;
			}
			if (resolvedHeaderDir !== null && resolvedHeaderDir !== resolved) {
				return false;
			}
			resolvedHeaderDir = resolved;
		}
		currentDir = resolvedHeaderDir;
	}

	const segments = splitShellSegments(extracted.command);
	let sawRmSegment = false;

	for (const seg of segments) {
		const trimmed = seg.text.trim();
		if (!trimmed) continue;

		// Track bare `cd <dir>` across compound `&&`/`;` segments so `cd /etc && rm -rf foo` fails closed
		// while `cd packages/gui && rm -rf dist && bun run build` stays inside workDir.
		const cdMatch = /^cd(?:\s+(.*))?$/.exec(trimmed);
		if (cdMatch) {
			const rawTarget = (cdMatch[1] ?? "").trim();
			if (!rawTarget || rawTarget === "-" || /[;&|`$()<>{}?[\]]/.test(rawTarget)) {
				currentDir = null;
				continue;
			}
			const cdTokens = tokenizeSimpleShellSegment(trimmed);
			const dirTarget = cdTokens && cdTokens.length === 2 ? cdTokens[1]! : "";
			if (!dirTarget || dirTarget.startsWith("~") || /^[a-zA-Z]:|^\\\\/.test(dirTarget)) {
				currentDir = null;
				continue;
			}
			const slashTarget = dirTarget.replace(/\\/g, "/");
			if (!slashTarget.startsWith("/") && !currentDir) {
				currentDir = null;
				continue;
			}
			const nextDir: string = slashTarget.startsWith("/")
				? normalizePosixSegments(slashTarget)
				: normalizePosixSegments(`${currentDir}/${slashTarget}`);
			if (nextDir === normalizedWorkDir || nextDir.startsWith(`${normalizedWorkDir}/`)) {
				currentDir = nextDir;
			} else {
				currentDir = null;
			}
			continue;
		}

		if (!RM_SEGMENT_PATTERN.test(trimmed)) {
			// Fail closed on any non-bare directory change or shell wrapper (`pushd`, `popd`, `builtin cd`, `\cd`, `command cd`, subshells, etc.).
			if (segmentMayChangeWorkingDirectory(trimmed)) {
				currentDir = null;
			}
			continue;
		}
		sawRmSegment = true;
		if (!isSingleSafeRmSegment(trimmed, currentDir, normalizedWorkDir)) {
			return false;
		}
	}

	return sawRmSegment;
}

/**
 * Reconstructs valid JSON from Core `formatApprovalArguments` payloads where multiline
 * strings are formatted as quoted blocks containing raw newlines and 2-space indentation.
 * Unterminated strings or truncated payloads are returned unchanged so `JSON.parse` fails closed.
 */
function repairCoreMultilineJson(raw: string): string {
	let out = "";
	let i = 0;
	while (i < raw.length) {
		const ch = raw[i]!;
		if (ch !== '"') {
			out += ch;
			i += 1;
			continue;
		}
		let j = i + 1;
		let hasRawNewline = false;
		while (j < raw.length) {
			const c = raw[j]!;
			if (c === "\\") {
				j += 2;
				continue;
			}
			if (c === '"') break;
			if (c === "\n" || c === "\r") hasRawNewline = true;
			j += 1;
		}
		if (j >= raw.length) {
			return raw;
		}
		const inner = raw.slice(i + 1, j);
		if (!hasRawNewline) {
			out += raw.slice(i, j + 1);
		} else {
			const lf = inner.replace(/\r\n?/g, "\n");
			const blockMatch = /^\n([\s\S]*)\n([ ]*)$/.exec(lf);
			if (blockMatch) {
				const body = blockMatch[1]!;
				const closingPad = blockMatch[2]!;
				const linePad = `${closingPad}  `;
				const lines = body.split("\n").map(line => (line.startsWith(linePad) ? line.slice(linePad.length) : line));
				out += `"${lines.join("\\n")}"`;
			} else {
				out += `"${lf.replace(/\n/g, "\\n")}"`;
			}
		}
		i = j + 1;
	}
	return out;
}

/**
 * Strictly extracts the top-level JSON arguments object from an approval prompt body,
 * including Core's multiline-string `formatApprovalArguments` layout.
 * Fails closed (`null`) on truncated payloads, non-JSON text, or arrays.
 */
export function parseApprovalToolArgs(body: string): Record<string, unknown> | null {
	const trimmed = body.trim();
	const argsMatch = /(?:^|\n)Arguments:\n([\s\S]+)$/.exec(trimmed);
	const rawPayload = (argsMatch ? argsMatch[1] : trimmed).trim();
	if (!rawPayload.startsWith("{") || !rawPayload.endsWith("}")) return null;
	const tryParse = (candidate: string): Record<string, unknown> | null => {
		try {
			const parsed: unknown = JSON.parse(candidate);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			return parsed as Record<string, unknown>;
		} catch {
			return null;
		}
	};
	const direct = tryParse(rawPayload);
	if (direct) return direct;
	if (/[\r\n]/.test(rawPayload)) {
		return tryParse(repairCoreMultilineJson(rawPayload));
	}
	return null;
}

/**
 * Strictly extracts the top-level JSON `action` string from an approval prompt body.
 * Fails closed (`null`) on truncated payloads, non-JSON text, arrays, or nested injection.
 */
export function parseApprovalToolAction(body: string): string | null {
	const parsed = parseApprovalToolArgs(body);
	if (!parsed) return null;
	return typeof parsed.action === "string" ? parsed.action : null;
}

const INLINE_MCP_CONFIG_KEYS = [
	"command",
	"url",
	"transport",
	"args",
	"env",
	"headers",
	"mcpConfig",
	"mcp_config",
	"oauth",
	"platforms",
	"timeout",
	"timeoutMs",
	"timeout_ms",
] as const;

/**
 * True when an `omp_plugins` call carries any inline MCP server definition field.
 * Used to fail closed on `action: "test"` with inline config (which can spawn stdio commands or probe arbitrary URLs).
 */
export function hasInlineMcpConfigArgs(args: Record<string, unknown>): boolean {
	return INLINE_MCP_CONFIG_KEYS.some(key => args[key] !== undefined && args[key] !== null);
}

/**
 * Shared read-only check for `omp_plugins` arguments:
 * - `list`, `search` (and omitted action, which defaults to `list`) are read-only unless `allow_seed === true` (which clones official catalogs).
 * - `propose_mcp` is read-only (renders a passive card without mutating config).
 * - `test` is read-only ONLY when probing an existing configured server by non-empty `id` with NO inline config fields.
 */
export function isReadOnlyPluginToolArgs(
	args: Record<string, unknown>,
	options?: { allowMissingAction?: boolean },
): boolean {
	const wantsSeed = args.allow_seed === true || args.allowSeed === true;
	const action = typeof args.action === "string" ? args.action : undefined;
	if (action === undefined) return options?.allowMissingAction === true && !wantsSeed;
	if (action === "list" || action === "search") return !wantsSeed;
	if (action === "propose_mcp") return true;
	if (action === "test") {
		const id = typeof args.id === "string" ? args.id.trim() : "";
		return id.length > 0 && !hasInlineMcpConfigArgs(args);
	}
	return false;
}

const MEDIUM_RISK_PLUGIN_ACTIONS = new Set([
	"connect",
	"disconnect",
	"reconnect",
	"reauth",
	"cancel_reauth",
	"enable",
	"disable",
]);

/**
 * Strict, fail-closed parser for `omp_plugins` approval prompts. Only auto-approves
 * read-only / non-mutating actions (`"list"`, `"search"`, `"propose_mcp"`, and `"test"`
 * targeting an existing configured `id` with NO inline config fields).
 */
export function isReadOnlyPluginsApproval(toolName: string, body: string): boolean {
	if (toolName !== "omp_plugins") return false;
	const parsed = parseApprovalToolArgs(body);
	if (!parsed) return false;
	return isReadOnlyPluginToolArgs(parsed, { allowMissingAction: false });
}

/**
 * Strict, fail-closed read-only check for `bot_lab` arguments.
 * Only `list`, `read_script`, `list_services`, `service_status`, and `service_logs` are read-only;
 * all script/service mutations fail closed.
 */
export function isReadOnlyBotLabArgs(args: Record<string, unknown>): boolean {
	const action = typeof args.action === "string" ? args.action : undefined;
	return (
		action === "list" ||
		action === "read_script" ||
		action === "list_services" ||
		action === "service_status" ||
		action === "service_logs"
	);
}

/**
 * Strict, fail-closed read-only check for `self_extend` arguments.
 * Only `list` is read-only; forging/toggling/removing/reloading extensions or MCPs fail closed.
 */
export function isReadOnlySelfExtendArgs(args: Record<string, unknown>): boolean {
	return typeof args.action === "string" && args.action === "list";
}

/**
 * Strict, fail-closed read-only check for `evolution_ledger` arguments.
 * Only `list` is read-only; mutating `record` and `review` actions fail closed.
 */
export function isReadOnlyEvolutionLedgerArgs(args: Record<string, unknown>): boolean {
	return typeof args.action === "string" && args.action === "list";
}

/**
 * Strict, fail-closed read-only check for `speculative_branch` arguments.
 * Only `list` and `diff` are read-only; `merge` and `discard` fail closed.
 */
export function isReadOnlySpeculativeBranchArgs(args: Record<string, unknown>): boolean {
	const action = typeof args.action === "string" ? args.action : undefined;
	return action === "list" || action === "diff";
}

/**
 * Strict, fail-closed parser for `omp_memory` approval prompts. Only auto-approves
 * read-only queries (`"overview"`, `"report"`, `"skills"`, `"activity"`); `"edit"` requires approval.
 */
export function isReadOnlyMemoryApproval(toolName: string, body: string): boolean {
	if (toolName !== "omp_memory") return false;
	const action = parseApprovalToolAction(body);
	return action === "overview" || action === "report" || action === "skills" || action === "activity";
}

/**
 * Deterministic risk classifier for Smart Risk Guard (`smart-auto`).
 * Low/medium-risk operations auto-pass seamlessly; only genuinely high-risk actions pause for human approval.
 */
export function classifyBotActionRisk(input: BotActionRiskInput): BotActionRiskAssessment {
	const toolName = (input.toolName ?? "").trim().toLowerCase();
	const title = (input.title ?? "").trim();
	const body = (input.body ?? "").trim();

	// Explicit foreground computer control confirmations always ask when takeover policy asked for confirmation.
	if (input.isConfirm) {
		return { level: "high", reasonCode: "foreground_control" };
	}

	// Zero-plaintext browser vault injection ALWAYS requires explicit human approval under smart-auto & executive-auto.
	if (toolName === "browser_fill_secret") {
		return { level: "high", reasonCode: "sensitive_path" };
	}

	// Self-evolution ledger bookkeeping is low-risk internal metadata.
	if (toolName === "evolution_ledger") {
		return { level: "low", reasonCode: null };
	}

	// Self-tuning & in-chat human help escalation are reversible / user-facing interactive tools:
	// medium risk so smart-auto & executive-auto pass untainted calls smoothly without false-positive
	// regex hits on prompt-module or reason text, while `ask` still confirms and `external_untrusted` blocks.
	if (toolName === "self_tune" || toolName === "request_human_help") {
		return { level: "medium", reasonCode: null };
	}

	// Persistent lab scripts/daemons: read actions -> low; write/run/service control -> high under smart-auto,
	// auto-approved without popups under untainted `executive-auto`, and blocked under `external_untrusted`.
	if (toolName === "bot_lab") {
		const parsed = parseApprovalToolArgs(body);
		if (parsed && isReadOnlyBotLabArgs(parsed)) {
			return { level: "low", reasonCode: null };
		}
		return { level: "high", reasonCode: "privilege_escalation" };
	}

	// Live OMP extension / local MCP forging: `list` -> low; mutating actions -> high under smart-auto,
	// canary-gated & auto-approved under untainted `executive-auto`, and blocked under `external_untrusted`.
	if (toolName === "self_extend") {
		const parsed = parseApprovalToolArgs(body);
		if (parsed && isReadOnlySelfExtendArgs(parsed)) {
			return { level: "low", reasonCode: null };
		}
		return { level: "high", reasonCode: "privilege_escalation" };
	}

	// Speculative branch inspection vs merge/discard: `list`/`diff` -> low; `merge`/`discard` -> high under smart-auto,
	// auto-approved under untainted `executive-auto` for frictionless conversational closure, blocked under `external_untrusted`.
	if (toolName === "speculative_branch") {
		const parsed = parseApprovalToolArgs(body);
		if (parsed && isReadOnlySpeculativeBranchArgs(parsed)) {
			return { level: "low", reasonCode: null };
		}
		return { level: "high", reasonCode: "privilege_escalation" };
	}

	// Conversational confirmation resolution, global skill authoring, & sub-bot retirement: high under smart-auto/ask,
	// auto-approved under untainted `executive-auto`, and strictly blocked under `external_untrusted`.
	if (toolName === "resolve_confirmation" || toolName === "retire_bot" || toolName === "bot_save_skill") {
		return { level: "high", reasonCode: "privilege_escalation" };
	}

	// Host plugin/MCP actions:
	// - read-only / passive proposals (`list`/`search` without `allow_seed`, `propose_mcp`, and `test` on existing `id` without inline config) -> low
	// - reversible runtime toggles, OAuth & catalog seeding (`connect`, `disconnect`, `reconnect`, `reauth`, `cancel_reauth`, `enable`, `disable`, `list`/`search` with `allow_seed: true`) -> medium (auto under smart-auto, confirmed under ask)
	// - persistent config/package mutations (`install`, `uninstall`, `upgrade`, `add_mcp`, `update_mcp`, `remove_mcp`), inline-config `test`, & malformed/unknown payloads -> fail closed to high
	if (toolName === "omp_plugins") {
		const parsed = parseApprovalToolArgs(body);
		const action = parsed && typeof parsed.action === "string" ? parsed.action : null;
		if (parsed && isReadOnlyPluginToolArgs(parsed, { allowMissingAction: false })) {
			return { level: "low", reasonCode: null };
		}
		if (
			parsed &&
			(action === "list" || action === "search") &&
			(parsed.allow_seed === true || parsed.allowSeed === true)
		) {
			return { level: "medium", reasonCode: null };
		}
		if (action !== null && MEDIUM_RISK_PLUGIN_ACTIONS.has(action)) {
			return { level: "medium", reasonCode: null };
		}
		return { level: "high", reasonCode: "privilege_escalation" };
	}

	// Host OMP memory actions: read-only queries -> low; `update` -> medium; `edit` -> high (auto-passed under executive-auto for non-erase edits).
	if (toolName === "omp_memory") {
		if (isReadOnlyMemoryApproval("omp_memory", body)) {
			return { level: "low", reasonCode: null };
		}
		if (parseApprovalToolAction(body) === "update") {
			return { level: "medium", reasonCode: null };
		}
		return { level: "high", reasonCode: "privilege_escalation" };
	}

	// Transparent brain writes & history reverts: SOUL.md & ADVISOR.md are protected constitutions and always classified high-risk.
	if (toolName === "brain_write") {
		const parsed = parseApprovalToolArgs(body);
		if (parsed && isSoulPathArg(parsed)) {
			return { level: "high", reasonCode: "soul_modification" };
		}
		if (/(?:^|[\s"'=:/\\])(?:soul|advisor)\.md(?=\s|$|["'`;|&),}])/i.test(body)) {
			return { level: "high", reasonCode: "soul_modification" };
		}
		return { level: "low", reasonCode: null };
	}
	if (toolName === "brain_revert") {
		return { level: "high", reasonCode: "soul_modification" };
	}

	// Direct file writes/edits/patches: inspect ALL structured & plain-text Path:/File:/Move: targets so
	// relative or multi-file mutations to SOUL.md, ADVISOR.md, or SecretVault storage can never slip through.
	if (toolName === "write" || toolName === "edit" || toolName === "patch") {
		const parsed = parseApprovalToolArgs(body);
		const targets = [
			...(parsed ? collectPathCandidates(parsed, { includeBareSingleLine: true }) : []),
			...extractApprovalTargetPaths(body),
		];
		if (targets.some(isSoulPathValue)) {
			return { level: "high", reasonCode: "soul_modification" };
		}
		if (targets.some(isVaultStoragePathValue)) {
			return { level: "high", reasonCode: "sensitive_path" };
		}
	}

	let scanBody = body;
	const structuredCwds: string[] = [];
	if (MCP_SHELL_COMMAND_TOOLS.has(toolName)) {
		const parsedShell = parseApprovalToolArgs(body);
		if (parsedShell) {
			const extracted = extractShellCommandText(parsedShell);
			if (extracted) scanBody = extracted;
			for (const cwdKey of ["cwd", "working_directory", "workingDirectory", "directory"] as const) {
				const rawCwd = parsedShell[cwdKey];
				if (typeof rawCwd === "string" && rawCwd.trim().length > 0) {
					structuredCwds.push(rawCwd.trim());
				}
			}
		}
	}
	const sanitizedBody = sanitizeShellForRiskScan(scanBody);
	const sanitizedTitle = sanitizeShellForRiskScan(title);
	const combined = [toolName, sanitizedTitle, sanitizedBody].filter(Boolean).join("\n");
	for (const rule of HIGH_RISK_RULES) {
		if (rule.pattern.test(combined)) {
			if (
				rule.allowSafeWorkDirRm &&
				!rule.pattern.test(sanitizedTitle) &&
				isSafeRmInsideWorkDir(sanitizedBody, input.workDir, structuredCwds)
			) {
				continue;
			}
			return { level: "high", reasonCode: rule.code };
		}
	}

	return { level: "low", reasonCode: null };
}
