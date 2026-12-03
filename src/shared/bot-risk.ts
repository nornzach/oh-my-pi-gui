import type { BotApprovalMode, BotGlobalApprovalPolicy } from "./bot-protocol";

export const DEFAULT_GLOBAL_APPROVAL_POLICY: BotGlobalApprovalPolicy = "smart-auto";

export type BotActionRiskLevel = "low" | "high";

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

const HIGH_RISK_RULES: Array<{ code: BotRiskReasonCode; pattern: RegExp }> = [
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
	// System/service control & destructive process termination
	{
		code: "system_control",
		pattern:
			/\b(?:shutdown|reboot|halt|poweroff|init\s+[06]|systemctl\s+(?:stop|disable|mask|restart)|launchctl\s+(?:unload|bootout|remove)|killall|pkill\s+-9|kill\s+-9|csrutil|nvram)\b/i,
	},
	// Sensitive credentials and OS system directories (require boundary before dotfile so domains like docs.aws.amazon.com don't match)
	{
		code: "sensitive_path",
		pattern:
			/(?:^|[\s"'=:/])(?:~\/|\$HOME\/|\/Users\/[^/\s]+\/|\/home\/[^/\s]+\/)?\.(?:ssh|aws|gnupg|kube|netrc|npmrc|pypirc|docker\/config\.json)(?:\/|\b)/i,
	},
	{
		code: "sensitive_path",
		pattern:
			/(?:^|[\s"'=])(?:\/etc\/(?:passwd|shadow|sudoers|hosts|ssh)|\/System\/|\/usr\/(?:bin|sbin|local\/bin)\/|id_(?:rsa|ed25519)\b|security\s+find-(?:generic|internet)-password)/i,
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

function isSafeRmInsideWorkDir(text: string, workDir?: string | null): boolean {
	if (!workDir) return false;
	const normalizedWorkDir = normalizePosixSegments(workDir.replace(/\\/g, "/").replace(/\/+$/, ""));
	if (!normalizedWorkDir || normalizedWorkDir === "/") return false;
	// Only treat `rm -rf <target>` as safe when it is a single simple command with no shell chaining
	// and every target resolves strictly inside the bot's own workspace directory.
	if (/[;&|`$()<>]/.test(text)) return false;
	const tokens = text.trim().split(/\s+/);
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
		if (!target || target.includes("*") || target.startsWith("~")) return false;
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

	const combined = [toolName, title, body].filter(Boolean).join("\n");
	for (const rule of HIGH_RISK_RULES) {
		if (rule.pattern.test(combined)) {
			if (rule.code === "destructive_delete" && isSafeRmInsideWorkDir(body, input.workDir)) {
				continue;
			}
			return { level: "high", reasonCode: rule.code };
		}
	}

	return { level: "low", reasonCode: null };
}
