import { redactBotSecretsDeep } from "./bot-core/secrets";
import type { BotApprovalMode, BotComputerTakeover, BotGlobalApprovalPolicy } from "./bot-protocol";

export const DEFAULT_GLOBAL_APPROVAL_POLICY: BotGlobalApprovalPolicy = "smart-auto";

export type BotActionRiskLevel = "low" | "medium" | "high";

export type BotRiskReasonCode =
	| "destructive_delete"
	| "privilege_escalation"
	| "sensitive_path"
	| "destructive_git"
	| "destructive_infra"
	| "remote_code_pipe"
	| "system_control"
	| "foreground_control"
	| "irreversible_external";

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
	if (botMode === "full-auto") return "full-auto";
	return "ask";
}

/** Map a resolved bot policy to the `--approval-mode` flag passed to the bundled omp sidecar. */
export function sidecarApprovalModeFor(policy: BotGlobalApprovalPolicy): "yolo" | "always-ask" | "write" {
	if (policy === "full-auto") return "yolo";
	if (policy === "ask") return "always-ask";
	return "write";
}

/** Under smart-auto and full-auto, routines apply immediately with an Undo receipt instead of blocking. */
export function shouldAutoApplyRoutine(policy: BotGlobalApprovalPolicy): boolean {
	return policy !== "ask";
}

/**
 * Unified approval auto-pass decision shared by both `bot-host` (Docker/Remote)
 * and `local-bot` (Zero-Docker) runtimes.
 * - `ask` NEVER auto-approves, even if `computerTakeover` is `"foreground"` or `"always"`.
 * - `full-auto` auto-approves all requests, including foreground computer control confirmations.
 * - `smart-auto` auto-approves low-risk actions and foreground confirmations when the bot
 *   explicitly opted into `"foreground"` or `"always"` computer takeover.
 */
export function shouldAutoApproveBotAction(input: {
	effectivePolicy: BotGlobalApprovalPolicy;
	isConfirmApproval: boolean;
	risk: BotActionRiskAssessment;
	computerTakeover?: BotComputerTakeover | null;
}): boolean {
	if (input.effectivePolicy === "ask") return false;
	if (input.effectivePolicy === "full-auto") return true;
	if (input.isConfirmApproval && (input.computerTakeover === "foreground" || input.computerTakeover === "always")) {
		return true;
	}
	return input.risk.level === "low" || input.risk.level === "medium";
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
		pattern: /\b(?:shred|srm|wipefs|mkfs(?:\.[a-z0-9]+)?|fdisk|parted|diskutil\s+erase(?:Disk|Volume)?|dd\s+if=)\b/i,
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
];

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

function extractSingleLineBashCommand(body: string): string | null {
	const lines = body
		.split(/\r?\n/)
		.map(line => line.trim())
		.filter(Boolean);
	if (lines.length === 0) return null;
	// Only permit single-command payloads (allowing benign metadata lines like "Reason:" / "Cwd:" / "Timeout:" only, never arbitrary trailing shell lines).
	const commandLines = lines.filter(line => !/^(?:Reason|Cwd|Working directory|Timeout|Directory):/i.test(line));
	if (commandLines.length !== 1) return null;
	const only = commandLines[0]!;
	return /^Command:\s*/i.test(only) ? only.replace(/^Command:\s*/i, "").trim() : only;
}

function isSafeRmInsideWorkDir(text: string, workDir?: string | null): boolean {
	if (!workDir) return false;
	const normalizedWorkDir = normalizePosixSegments(workDir.replace(/\\/g, "/").replace(/\/+$/, ""));
	if (!normalizedWorkDir || normalizedWorkDir === "/") return false;
	const command = extractSingleLineBashCommand(text);
	if (!command) return false;
	// Reject any shell chaining, subshells, globs, brace expansion, or newlines.
	if (/[;&|`$()<>{}?[\]\r\n]/.test(command)) return false;
	const tokens = command.split(/\s+/);
	if (tokens.length < 3 || tokens[0] !== "rm") return false;
	const targets: string[] = [];
	let endOfOptions = false;
	for (let i = 1; i < tokens.length; i++) {
		const raw = tokens[i]!;
		if (!endOfOptions && raw === "--") {
			endOfOptions = true;
			continue;
		}
		if (!endOfOptions && raw.startsWith("-")) continue;
		targets.push(raw.replace(/^["']|["']$/g, ""));
	}
	if (targets.length === 0) return false;
	return targets.every(target => {
		if (!target || /[*?{}[\]]/.test(target) || target.startsWith("~")) return false;
		// Reject Windows drive or UNC paths
		if (/^[a-zA-Z]:|^\\\\/.test(target)) return false;
		const slashTarget = target.replace(/\\/g, "/");
		const resolved = slashTarget.startsWith("/")
			? normalizePosixSegments(slashTarget)
			: normalizePosixSegments(`${normalizedWorkDir}/${slashTarget}`);
		if (!resolved || resolved === normalizedWorkDir || resolved === "/") return false;
		return resolved.startsWith(`${normalizedWorkDir}/`) && resolved.length > normalizedWorkDir.length + 1;
	});
}

/**
 * Strictly extracts the top-level JSON arguments object from an approval prompt body.
 * Fails closed (`null`) on truncated payloads, non-JSON text, or arrays.
 */
export function parseApprovalToolArgs(body: string): Record<string, unknown> | null {
	const trimmed = body.trim();
	const argsMatch = /(?:^|\n)Arguments:\n([\s\S]+)$/.exec(trimmed);
	const rawPayload = (argsMatch ? argsMatch[1] : trimmed).trim();
	if (!rawPayload.startsWith("{") || !rawPayload.endsWith("}")) return null;
	try {
		const parsed: unknown = JSON.parse(rawPayload);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		return parsed as Record<string, unknown>;
	} catch {
		return null;
	}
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
 * Strict, fail-closed parser for `omp_memory` approval prompts. Only auto-approves
 * read-only queries (`"overview"`, `"report"`, `"skills"`); `"edit"` requires approval.
 */
export function isReadOnlyMemoryApproval(toolName: string, body: string): boolean {
	if (toolName !== "omp_memory") return false;
	const action = parseApprovalToolAction(body);
	return action === "overview" || action === "report" || action === "skills";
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

	// Host OMP memory mutations (`action: "edit"`) modify global/project memory — fail closed unless read-only.
	if (toolName === "omp_memory") {
		if (isReadOnlyMemoryApproval("omp_memory", body)) {
			return { level: "low", reasonCode: null };
		}
		return { level: "high", reasonCode: "privilege_escalation" };
	}

	const combined = [toolName, title, body].filter(Boolean).join("\n");
	for (const rule of HIGH_RISK_RULES) {
		if (rule.pattern.test(combined)) {
			if (rule.allowSafeWorkDirRm && !rule.pattern.test(title) && isSafeRmInsideWorkDir(body, input.workDir)) {
				continue;
			}
			return { level: "high", reasonCode: rule.code };
		}
	}

	return { level: "low", reasonCode: null };
}
