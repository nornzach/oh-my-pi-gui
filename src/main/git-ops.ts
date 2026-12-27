/**
 * Native Git operations for the desktop Diff / Repository panel.
 * Always invokes `git` directly via `execFile`/`spawn` (no shell interpolation),
 * uses NUL-delimited porcelain output (`-z`) + `--literal-pathspecs` + repo-root
 * resolution so non-ASCII filenames, special characters, and subdirectory
 * workspaces behave identically across macOS/Windows/Linux.
 */
import { execFile, spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { shell } from "electron";
import type { IpcGitFileEntry, IpcGitOpResult, IpcGitStatusDetailed } from "../shared/ipc-types";
import { shellSpawnEnv } from "./shell-env";
import { resolveWithin } from "./workspace-paths";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const GIT_HOOK_TIMEOUT_MS = 120_000;
const GIT_SYNC_TIMEOUT_MS = 180_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const STASH_REF_RE = /^stash@\{\d+\}$/;

async function gitEnv(proxyEnv?: () => Promise<Record<string, string>>): Promise<NodeJS.ProcessEnv> {
	const [shellEnv, proxy] = await Promise.all([
		shellSpawnEnv().catch(() => ({})),
		proxyEnv ? proxyEnv().catch(() => ({})) : Promise.resolve({}),
	]);
	return { ...process.env, ...shellEnv, ...proxy, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
}

async function runGit(
	cwd: string,
	args: string[],
	proxyEnv?: () => Promise<Record<string, string>>,
	timeoutMs = GIT_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string }> {
	const result = await execFileAsync("git", args, {
		cwd,
		timeout: timeoutMs,
		maxBuffer: GIT_MAX_BUFFER,
		env: await gitEnv(proxyEnv),
		windowsHide: true,
	});
	return { stdout: result.stdout, stderr: result.stderr };
}

function touchesGitDir(relPath: string): boolean {
	return relPath.split(/[\\/]+/).some(seg => seg.length > 0 && seg.toLowerCase().replace(/[. ]+$/, "") === ".git");
}

async function resolveRepoRoot(cwd: string): Promise<string | null> {
	try {
		const { stdout } = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
		const top = stdout.trim();
		return top || null;
	} catch {
		return null;
	}
}

function errorMessage(cause: unknown): string {
	if (
		cause &&
		typeof cause === "object" &&
		"stderr" in cause &&
		typeof cause.stderr === "string" &&
		cause.stderr.trim()
	) {
		return cause.stderr.trim();
	}
	return cause instanceof Error ? cause.message : String(cause);
}

/** Parse `git status --porcelain=v1 -z -b --untracked-files=all`. */
function parsePorcelainStatusZ(stdout: string): {
	branch: string;
	upstream?: string;
	ahead: number;
	behind: number;
	staged: IpcGitFileEntry[];
	unstaged: IpcGitFileEntry[];
} {
	const tokens = stdout.split("\0");
	let branch = "";
	let upstream: string | undefined;
	let ahead = 0;
	let behind = 0;
	const staged: IpcGitFileEntry[] = [];
	const unstaged: IpcGitFileEntry[] = [];

	for (let i = 0; i < tokens.length; i++) {
		const entry = tokens[i];
		if (!entry) continue;
		if (entry.startsWith("## ")) {
			const header = entry.slice(3).trim();
			const bracketIdx = header.indexOf(" [");
			const refPart = bracketIdx >= 0 ? header.slice(0, bracketIdx) : header;
			const metaPart = bracketIdx >= 0 ? header.slice(bracketIdx + 2, header.endsWith("]") ? -1 : undefined) : "";
			if (refPart.startsWith("No commits yet on ")) {
				branch = refPart.slice("No commits yet on ".length);
			} else if (refPart.includes("...")) {
				const [local, remote] = refPart.split("...", 2);
				branch = local ?? "";
				upstream = remote || undefined;
			} else {
				branch = refPart;
			}
			const aheadMatch = /ahead (\d+)/.exec(metaPart);
			const behindMatch = /behind (\d+)/.exec(metaPart);
			if (aheadMatch) ahead = Number(aheadMatch[1]);
			if (behindMatch) behind = Number(behindMatch[1]);
			continue;
		}
		if (entry.length < 4) continue;
		const x = entry[0]!;
		const y = entry[1]!;
		const filePath = entry.slice(3);
		let oldPath: string | undefined;
		// In `-z` porcelain v1, renames/copies emit `XY newPath\0oldPath\0`.
		if (x === "R" || x === "C" || y === "R" || y === "C") {
			oldPath = tokens[++i] || undefined;
		}
		if (x === "?" && y === "?") {
			unstaged.push({ path: filePath, status: "?", untracked: true });
			continue;
		}
		if (x !== " " && x !== "?") {
			staged.push({ path: filePath, status: x, ...(oldPath && (x === "R" || x === "C") ? { oldPath } : {}) });
		}
		if (y !== " " && y !== "?") {
			unstaged.push({ path: filePath, status: y, ...(oldPath && (y === "R" || y === "C") ? { oldPath } : {}) });
		}
	}
	return { branch, upstream, ahead, behind, staged, unstaged };
}

export async function gitStatusDetailed(cwd: string | null): Promise<IpcGitStatusDetailed> {
	if (!cwd) {
		return { isRepo: false, branch: "", ahead: 0, behind: 0, staged: [], unstaged: [], branches: [], stashes: [] };
	}
	try {
		const repoRoot = await resolveRepoRoot(cwd);
		if (!repoRoot) {
			return { isRepo: false, branch: "", ahead: 0, behind: 0, staged: [], unstaged: [], branches: [], stashes: [] };
		}
		const [{ stdout: statusOut }, branchRes, stashRes] = await Promise.all([
			runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-b", "--untracked-files=all"]),
			runGit(repoRoot, ["branch", "--format=%(refname:short)"]).catch(() => ({ stdout: "", stderr: "" })),
			runGit(repoRoot, ["stash", "list", "--format=%gd%x09%gs"]).catch(() => ({ stdout: "", stderr: "" })),
		]);
		const parsed = parsePorcelainStatusZ(statusOut);
		const branches = branchRes.stdout
			.split(/\r?\n/)
			.map(line => line.trim())
			.filter(line => Boolean(line) && !line.startsWith("("));
		const stashes = stashRes.stdout
			.split(/\r?\n/)
			.filter(Boolean)
			.map((line, index) => {
				const [ref, label] = line.split("\t");
				return { index, ref: ref ?? `stash@{${index}}`, label: label ?? line };
			});
		return { isRepo: true, ...parsed, branches, stashes };
	} catch (cause) {
		const msg = errorMessage(cause);
		if (/not a git repository/i.test(msg)) {
			return { isRepo: false, branch: "", ahead: 0, behind: 0, staged: [], unstaged: [], branches: [], stashes: [] };
		}
		return {
			isRepo: false,
			branch: "",
			ahead: 0,
			behind: 0,
			staged: [],
			unstaged: [],
			branches: [],
			stashes: [],
			error: msg,
		};
	}
}

export async function gitStage(cwd: string | null, paths?: string[]): Promise<IpcGitOpResult> {
	if (!cwd) return { ok: false, error: "No workspace directory" };
	const repoRoot = await resolveRepoRoot(cwd);
	if (!repoRoot) return { ok: false, error: "Not a git repository" };
	try {
		if (paths !== undefined) {
			const cleanPaths = Array.isArray(paths)
				? paths.filter((p): p is string => typeof p === "string" && p.length > 0)
				: [];
			if (cleanPaths.length === 0) return { ok: true };
			await runGit(repoRoot, ["--literal-pathspecs", "add", "--", ...cleanPaths]);
			return { ok: true };
		}
		await runGit(repoRoot, ["add", "-A"]);
		return { ok: true };
	} catch (cause) {
		return { ok: false, error: errorMessage(cause) };
	}
}

export async function gitUnstage(cwd: string | null, paths?: string[]): Promise<IpcGitOpResult> {
	if (!cwd) return { ok: false, error: "No workspace directory" };
	const repoRoot = await resolveRepoRoot(cwd);
	if (!repoRoot) return { ok: false, error: "Not a git repository" };
	const explicit = paths !== undefined;
	const cleanPaths = Array.isArray(paths)
		? paths.filter((p): p is string => typeof p === "string" && p.length > 0)
		: [];
	if (explicit && cleanPaths.length === 0) return { ok: true };
	try {
		const args =
			cleanPaths.length > 0 ? ["--literal-pathspecs", "reset", "HEAD", "--", ...cleanPaths] : ["reset", "HEAD"];
		await runGit(repoRoot, args);
		return { ok: true };
	} catch (cause) {
		// Initial commit repositories have no HEAD yet; fall back to `git rm --cached`.
		if (/ambiguous argument 'HEAD'|Needed a single revision/i.test(errorMessage(cause))) {
			try {
				const fallback =
					cleanPaths.length > 0
						? ["--literal-pathspecs", "rm", "--cached", "-r", "--", ...cleanPaths]
						: ["rm", "--cached", "-r", "."];
				await runGit(repoRoot, fallback);
				return { ok: true };
			} catch (fallbackCause) {
				return { ok: false, error: errorMessage(fallbackCause) };
			}
		}
		return { ok: false, error: errorMessage(cause) };
	}
}

export async function gitDiscard(cwd: string | null, targetPath: string, untracked?: boolean): Promise<IpcGitOpResult> {
	if (!cwd || typeof targetPath !== "string" || targetPath.trim().length === 0) {
		return { ok: false, error: "Invalid path" };
	}
	const repoRoot = await resolveRepoRoot(cwd);
	if (!repoRoot) return { ok: false, error: "Not a git repository" };
	try {
		if (untracked) {
			const root = await fs.realpath(repoRoot);
			// Preserve leading/trailing spaces verbatim (never `.trim()` filenames).
			const candidate = resolveWithin(root, targetPath);
			if (!candidate || candidate === root) return { ok: false, error: "Path outside repository" };
			if (touchesGitDir(path.relative(root, candidate))) {
				return { ok: false, error: "Cannot discard .git metadata" };
			}
			// Verify parent via realpath and leaf via lstat so symlinks are trashed directly, never dereferenced.
			const realParent = await fs.realpath(path.dirname(candidate));
			if (!resolveWithin(root, realParent)) return { ok: false, error: "Path outside repository" };
			const abs = path.join(realParent, path.basename(candidate));
			if (!resolveWithin(root, abs) || abs === root) return { ok: false, error: "Path outside repository" };
			// Re-verify canonical path after realpath so symlinks pointing into `.git` cannot bypass protection.
			if (touchesGitDir(path.relative(root, abs))) {
				return { ok: false, error: "Cannot discard .git metadata" };
			}
			const stat = await fs.lstat(abs);
			if (stat.isSymbolicLink()) {
				const targetReal = await fs.realpath(abs).catch(() => null);
				if (targetReal && touchesGitDir(path.relative(root, targetReal))) {
					return { ok: false, error: "Cannot discard .git metadata" };
				}
			}
			await shell.trashItem(abs);
			return { ok: true };
		}
		await runGit(repoRoot, ["--literal-pathspecs", "checkout", "--", targetPath]);
		return { ok: true };
	} catch (cause) {
		return { ok: false, error: errorMessage(cause) };
	}
}

export async function gitCommit(cwd: string | null, message: string, amend?: boolean): Promise<IpcGitOpResult> {
	if (!cwd) return { ok: false, error: "No workspace directory" };
	const repoRoot = await resolveRepoRoot(cwd);
	if (!repoRoot) return { ok: false, error: "Not a git repository" };
	const trimmed = typeof message === "string" ? message.trim() : "";
	if (!trimmed && !amend) return { ok: false, error: "Commit message is required" };
	try {
		const args = ["commit"];
		if (amend) args.push("--amend");
		if (trimmed) args.push("-m", trimmed);
		else args.push("--no-edit");
		const { stdout } = await runGit(repoRoot, args, undefined, GIT_SYNC_TIMEOUT_MS);
		return { ok: true, output: stdout.trim() };
	} catch (cause) {
		return { ok: false, error: errorMessage(cause) };
	}
}

export async function gitCheckoutBranch(cwd: string | null, branch: string, create?: boolean): Promise<IpcGitOpResult> {
	if (!cwd) return { ok: false, error: "No workspace directory" };
	const repoRoot = await resolveRepoRoot(cwd);
	if (!repoRoot) return { ok: false, error: "Not a git repository" };
	const trimmed = typeof branch === "string" ? branch.trim() : "";
	if (!trimmed || trimmed.startsWith("-")) return { ok: false, error: "Invalid branch name" };
	try {
		// Validate branch syntax before switching so ambiguous pathspecs cannot overwrite files.
		await runGit(repoRoot, ["check-ref-format", "--branch", trimmed]);
		const args = create ? ["switch", "-c", trimmed] : ["switch", trimmed];
		const { stdout, stderr } = await runGit(repoRoot, args, undefined, GIT_HOOK_TIMEOUT_MS);
		return { ok: true, output: (stdout || stderr).trim() };
	} catch (cause) {
		return { ok: false, error: errorMessage(cause) };
	}
}

export async function gitStash(
	cwd: string | null,
	action: "push" | "pop" | "drop",
	options?: { message?: string; ref?: string },
): Promise<IpcGitOpResult> {
	if (!cwd) return { ok: false, error: "No workspace directory" };
	const repoRoot = await resolveRepoRoot(cwd);
	if (!repoRoot) return { ok: false, error: "Not a git repository" };
	let args: string[];
	switch (action) {
		case "push":
			args =
				typeof options?.message === "string" && options.message.trim()
					? ["stash", "push", "-u", "-m", options.message.trim()]
					: ["stash", "push", "-u"];
			break;
		case "pop":
		case "drop": {
			const ref = typeof options?.ref === "string" ? options.ref.trim() : "";
			if (ref && !STASH_REF_RE.test(ref)) {
				return { ok: false, error: "Invalid stash reference" };
			}
			args = ref ? ["stash", action, ref] : ["stash", action];
			break;
		}
		default:
			return { ok: false, error: "Invalid stash action" };
	}
	try {
		const { stdout, stderr } = await runGit(repoRoot, args, undefined, GIT_HOOK_TIMEOUT_MS);
		return { ok: true, output: (stdout || stderr).trim() };
	} catch (cause) {
		return { ok: false, error: errorMessage(cause) };
	}
}

export async function gitSync(
	cwd: string | null,
	action: "fetch" | "pull" | "push",
	proxyEnv?: () => Promise<Record<string, string>>,
): Promise<IpcGitOpResult> {
	if (!cwd) return { ok: false, error: "No workspace directory" };
	const repoRoot = await resolveRepoRoot(cwd);
	if (!repoRoot) return { ok: false, error: "Not a git repository" };
	let args: string[];
	switch (action) {
		case "fetch":
			args = ["fetch", "--prune"];
			break;
		case "pull":
			args = ["pull", "--ff-only"];
			break;
		case "push":
			args = ["push"];
			break;
		default:
			return { ok: false, error: "Invalid sync action" };
	}
	try {
		const { stdout, stderr } = await runGit(repoRoot, args, proxyEnv, GIT_SYNC_TIMEOUT_MS);
		return { ok: true, output: (stdout || stderr).trim() };
	} catch (cause) {
		return { ok: false, error: errorMessage(cause) };
	}
}

/** Extract patch header paths (`a/...` / `b/...`) to detect repo-root-relative vs cwd-relative patches. */
function patchHeaderPaths(patch: string): string[] {
	const paths: string[] = [];
	for (const line of patch.split(/\r?\n/)) {
		const match = /^(?:---|\+\+\+)\s+(?:"([ab]\/(?:\\.|[^"])*)"|([ab]\/[^\t\r\n]+?))(?:\t.*)?$/.exec(line);
		if (!match) continue;
		const raw = match[1] ? match[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\") : (match[2] ?? "");
		if (raw.length > 2) paths.push(raw.slice(2));
	}
	return paths;
}

/**
 * Reverse-apply a unified diff inside the workspace via stdin (no temp files).
 * Works in both git repositories and plain non-git workspaces, and avoids
 * double-prefixing `--directory` when a patch already carries repo-root-relative paths.
 */
export async function gitRevertPatch(cwd: string | null, patch: string): Promise<IpcGitOpResult> {
	if (!cwd || typeof patch !== "string" || !patch.trim()) return { ok: false, error: "Missing patch or workspace" };
	const repoRoot = await resolveRepoRoot(cwd);
	const realCwd = await fs.realpath(cwd).catch(() => cwd);
	const args = ["apply", "-R", "--unidiff-zero", "--whitespace=nowarn"];
	let runCwd = realCwd;
	if (repoRoot) {
		const realRoot = await fs.realpath(repoRoot).catch(() => repoRoot);
		const subdir = path.relative(realRoot, realCwd).split(path.sep).filter(Boolean).join("/");
		runCwd = realRoot;
		if (subdir && !subdir.startsWith("..")) {
			const headers = patchHeaderPaths(patch);
			const alreadyPrefixed = headers.length > 0 && headers.every(p => p.startsWith(`${subdir}/`));
			if (!alreadyPrefixed) args.push(`--directory=${subdir}`);
		}
	}
	args.push("-");

	const env = await gitEnv();
	const { promise, resolve } = Promise.withResolvers<IpcGitOpResult>();
	const child = spawn("git", args, { cwd: runCwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	let stdout = "";
	let stderr = "";
	let settled = false;
	const finish = (result: IpcGitOpResult) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve(result);
	};
	const timer = setTimeout(() => {
		child.kill("SIGKILL");
		finish({ ok: false, error: "git apply timed out" });
	}, GIT_TIMEOUT_MS);

	child.stdout.on("data", chunk => {
		stdout += String(chunk);
	});
	child.stderr.on("data", chunk => {
		stderr += String(chunk);
	});
	child.stdin.on("error", () => {});
	child.on("error", err => finish({ ok: false, error: err.message }));
	child.on("close", code => {
		if (code === 0) finish({ ok: true, output: (stdout || stderr).trim() });
		else finish({ ok: false, error: (stderr || stdout || `git apply exited with code ${code}`).trim() });
	});
	child.stdin.end(patch.endsWith("\n") ? patch : `${patch}\n`);
	return promise;
}
