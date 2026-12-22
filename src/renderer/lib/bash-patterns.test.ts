import { describe, expect, it } from "vitest";
import {
	bashPatternMatches,
	findMatchingBashRule,
	hasUnsafeAllowShellSyntax,
	isWildcardOnlyPattern,
	normalizeBashPattern,
	parseBashApprovalPrompt,
	parseBashPatternRules,
	resolveBashPatternLayers,
	splitCompoundBashCommand,
	suggestBashPatterns,
	upsertBashPatternRules,
} from "./bash-patterns";

describe("bash-patterns helpers (#125)", () => {
	it("matches anchored case-sensitive *-only globs with normalized whitespace", () => {
		expect(bashPatternMatches("git status*", "git status --short")).toBe(true);
		expect(bashPatternMatches("git   status *", "git status --porcelain")).toBe(true);
		expect(bashPatternMatches("git status", "git status --short")).toBe(false);
		expect(bashPatternMatches("GIT status*", "git status")).toBe(false);
		expect(bashPatternMatches("bun * test *", "bun --cwd=packages/gui test src/a.ts")).toBe(true);
		expect(normalizeBashPattern("  git\t status   -s  ")).toBe("git status -s");
		expect(isWildcardOnlyPattern("*")).toBe(true);
		expect(isWildcardOnlyPattern("  **  ")).toBe(true);
		expect(isWildcardOnlyPattern("git *")).toBe(false);
	});

	it("splits top-level compound shell chains safely (multiline &&, >|, |&, $'...', comments, heredocs, unbalanced {)", () => {
		const andChain = splitCompoundBashCommand("git status && bun test src/foo.ts && rg 'a && b' src");
		expect(andChain.segments).toEqual(["git status", "bun test src/foo.ts", "rg 'a && b' src"]);
		expect(andChain.isAndOnly).toBe(true);

		const multilineAnd = splitCompoundBashCommand("git status &&\nbun test src/a.ts &&\nrg foo src");
		expect(multilineAnd.segments).toEqual(["git status", "bun test src/a.ts", "rg foo src"]);
		expect(multilineAnd.operators).toEqual(["&&", "&&"]);
		expect(multilineAnd.isAndOnly).toBe(true);

		const ansiCQuote = splitCompoundBashCommand("echo $'it\\'s && fine' && git status");
		expect(ansiCQuote.segments).toEqual(["echo $'it\\'s && fine'", "git status"]);
		expect(ansiCQuote.isAndOnly).toBe(true);

		const clobber = splitCompoundBashCommand("echo hi >| out.txt && git status");
		expect(clobber.segments).toEqual(["echo hi >| out.txt", "git status"]);
		expect(clobber.isAndOnly).toBe(true);

		const stderrPipe = splitCompoundBashCommand("cmd1 |& cmd2 && cmd3");
		expect(stderrPipe.segments).toEqual(["cmd1", "cmd2", "cmd3"]);
		expect(stderrPipe.operators).toEqual(["|&", "&&"]);
		expect(stderrPipe.isAndOnly).toBe(false);

		const comment = splitCompoundBashCommand("git status # check && verify");
		expect(comment.segments).toEqual(["git status"]);
		expect(comment.isAndOnly).toBe(false);

		const heredoc = splitCompoundBashCommand("cat <<EOF\nline1\nline2\nEOF");
		expect(heredoc.segments).toEqual(["cat <<EOF\nline1\nline2\nEOF"]);
		expect(heredoc.isAndOnly).toBe(false);

		const unbalanced = splitCompoundBashCommand("echo { && rm -rf /");
		expect(unbalanced.segments).toEqual(["echo { && rm -rf /"]);
		expect(unbalanced.isAndOnly).toBe(false);
	});

	it("parses Core compound approval prompts (including […Nch elided…], multiline clauses, and unbalanced parens)", () => {
		const body = [
			"Command:",
			"  ✓ git status (allowed: git status*)",
			"  ? bun test src/very/long/path[…412ch elided…] (requires approval)",
		].join("\n");

		const parsed = parseBashApprovalPrompt(body, "git status && bun test src/very/long/path/to/file.test.ts");
		expect(parsed.isCompound).toBe(true);
		expect(parsed.isAndChain).toBe(true);
		expect(parsed.truncated).toBe(false);
		expect(parsed.segments).toEqual([
			{ command: "git status", coreStatus: "allowed", coreReason: "allowed: git status*" },
			{
				command: "bun test src/very/long/path/to/file.test.ts",
				coreStatus: "prompt",
				coreReason: "requires approval",
			},
		]);

		const multilineClauseBody = [
			"Command:",
			'  ? echo "line1',
			'line2" (requires approval)',
			"  ✓ echo (foo (allowed: echo (foo)",
		].join("\n");
		const parsedMultiline = parseBashApprovalPrompt(multilineClauseBody);
		expect(parsedMultiline.segments).toEqual([
			{ command: 'echo "line1\nline2"', coreStatus: "prompt", coreReason: "requires approval" },
			{ command: "echo (foo", coreStatus: "allowed", coreReason: "allowed: echo (foo" },
		]);
	});

	it("parses Reason metadata, ignores mismatched fullCommand, and never misparses single multiline commands as compound rows", () => {
		const critical = parseBashApprovalPrompt(
			"Reason: Critical pattern detected\nCommand: rm -rf /tmp/foo",
			"unrelated stale command",
		);
		expect(critical.isCritical).toBe(true);
		expect(critical.rawCommand).toBe("rm -rf /tmp/foo");

		const restricted = parseBashApprovalPrompt("Reason: Restricted folder: /etc\nCommand: ls /etc");
		expect(restricted.isRestrictedFolder).toBe(true);

		const commitMsg = parseBashApprovalPrompt(
			'Command: git commit -m "status:\n  ✓ build (allowed: x)\n  ? deploy (requires approval)"',
		);
		expect(commitMsg.isCompound).toBe(false);
		expect(commitMsg.segments).toHaveLength(1);
		expect(commitMsg.rawCommand).toContain("git commit -m");
	});

	it("uses a strict allowlist for wildcard suggestions and refuses wildcards for RCE/destructive/leading-flag/Windows commands", () => {
		expect(suggestBashPatterns("git status --short")).toEqual([
			{ pattern: "git status *", kind: "prefix" },
			{ pattern: "git status --short", kind: "exact" },
		]);
		expect(suggestBashPatterns("bun test src/foo.test.ts")).toEqual([
			{ pattern: "bun test *", kind: "prefix" },
			{ pattern: "bun test src/foo.test.ts", kind: "exact" },
		]);
		expect(suggestBashPatterns("rg foo src/")).toEqual([
			{ pattern: "rg *", kind: "prefix" },
			{ pattern: "rg foo src/", kind: "exact" },
		]);

		// Every dangerous, script-running, flag-prefixed, or unlisted command stays exact-only.
		for (const cmd of [
			"fd . -x rm -rf {}",
			"find . -delete",
			"bun run build",
			"npm run dev",
			"uv run script.py",
			"git config core.hooksPath /tmp/x",
			"git -C /repo push --force origin main",
			"git push origin main",
			"rm -rf ./tmp",
			"timeout 10 ls",
			"C:\\Windows\\System32\\cmd.exe /c dir",
			"powershell.exe -Command Get-Process",
		]) {
			expect(suggestBashPatterns(cmd), cmd).toEqual([{ pattern: cmd, kind: "exact" }]);
		}

		// Core […Nch elided…] truncation never leaks elision text into patterns.
		expect(suggestBashPatterns("bun test src/very/long[…412ch elided…]")).toEqual([
			{ pattern: "bun test *", kind: "prefix" },
			{ pattern: "bun test src/very/long*", kind: "prefix" },
		]);
		expect(suggestBashPatterns("rm -rf /some/very/long/path[…99ch elided…]")).toEqual([]);
	});

	it("separates global vs higher-layer rules without promoting project rules into global config", () => {
		const layers = resolveBashPatternLayers(
			[
				{ match: "curl *", approval: "allow" },
				{ match: "git status*", approval: "allow" },
			],
			{
				layers: ["global", "project"],
				globalValue: [{ match: "git status*", approval: "allow" }],
			},
		);
		expect(layers.higherLayer).toBe("project");
		expect(layers.globalReplaced).toBe(false);
		expect(layers.inheritedRules).toEqual([{ match: "curl *", approval: "allow" }]);
		expect(layers.globalRules).toEqual([{ match: "git status*", approval: "allow" }]);

		const replaced = resolveBashPatternLayers([], {
			layers: ["global", "project"],
			globalValue: [{ match: "git status*", approval: "allow" }],
		});
		expect(replaced.globalReplaced).toBe(true);
		expect(replaced.globalRules).toEqual([{ match: "git status*", approval: "allow" }]);
	});

	it("mirrors Core allow/deny env-stripping and unsafe-syntax guards in findMatchingBashRule", () => {
		const rules = parseBashPatternRules([
			{ match: "git push *", approval: "deny" },
			{ match: "*git*", approval: "allow", env: ["GIT_PAGER"] },
			{ match: "echo *", approval: "allow" },
		]);
		expect(findMatchingBashRule("FOO=1 git push origin main", rules)?.approval).toBe("deny");
		expect(findMatchingBashRule("GIT_PAGER=cat git status", rules)?.approval).toBe("allow");
		// Partial allowlist or disallowed leading env must NOT match `*git*`.
		expect(findMatchingBashRule("GIT_PAGER=cat LD_PRELOAD=evil.so git status", rules)).toBeUndefined();
		expect(findMatchingBashRule("LD_PRELOAD=evil.so git status", rules)).toBeUndefined();
		// Unsafe shell syntax never matches an `allow` rule.
		expect(findMatchingBashRule("echo $SECRET > leak.txt", rules)).toBeUndefined();
		expect(hasUnsafeAllowShellSyntax("echo $'it\\'s safe'")).toBe(false);
	});

	it("prepends new rules for first-match-wins precedence and preserves env on matching updates", () => {
		const existing = parseBashPatternRules([
			{ match: "git *", approval: "allow", env: ["CI"] },
			{ match: "bun test *", approval: "prompt" },
		]);
		const updated = upsertBashPatternRules(existing, [
			{ match: "git push *", approval: "deny" },
			{ match: "git   *", approval: "allow" },
		]);
		expect(updated).toEqual([
			{ match: "git push *", approval: "deny" },
			{ match: "git *", approval: "allow", env: ["CI"] },
			{ match: "bun test *", approval: "prompt" },
		]);
	});
});
