import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
	bindWorkspaceCheckpointEntry,
	captureWorkspaceCheckpoint,
	clearWorkspaceCheckpoints,
	listWorkspaceCheckpoints,
	restoreWorkspaceCheckpoint,
} from "./checkpoints";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cp-test-"));
	tempDirs.push(dir);
	return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
	const { stdout } = await execFileAsync("git", args, {
		cwd,
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
	});
	return stdout;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("workspace checkpoints", () => {
	it("captures and restores explicit file snapshots including removing newly created files", async () => {
		const cwd = await makeTempDir();
		const fileA = path.join(cwd, "a.txt");
		const fileB = path.join(cwd, "b.txt");
		await fs.writeFile(fileA, "original", "utf-8");

		const sessionKey = `test-session-${Date.now()}`;
		const cp = await captureWorkspaceCheckpoint(cwd, sessionKey, {
			label: "Before edit",
			paths: ["a.txt", "b.txt"],
		});
		expect(cp).not.toBeNull();
		expect(cp?.fileCount).toBe(2);
		expect(cp?.entryId).toBeUndefined();

		// Bind committed user entry ID after capture.
		expect(await bindWorkspaceCheckpointEntry(sessionKey, cp!.id, "entry-1", cwd)).toBe(true);
		const listed = await listWorkspaceCheckpoints(sessionKey, cwd);
		expect(listed).toHaveLength(1);
		expect(listed[0]?.entryId).toBe("entry-1");

		// Cross-workspace authorization refuses listing & restoring from a different cwd.
		const otherCwd = await makeTempDir();
		expect(await listWorkspaceCheckpoints(sessionKey, otherCwd)).toHaveLength(0);
		const denied = await restoreWorkspaceCheckpoint(sessionKey, cp!.id, otherCwd);
		expect(denied.ok).toBe(false);

		await fs.writeFile(fileA, "mutated", "utf-8");
		await fs.writeFile(fileB, "created later", "utf-8");

		const restored = await restoreWorkspaceCheckpoint(sessionKey, cp!.id, cwd);
		expect(restored.ok).toBe(true);
		expect(await fs.readFile(fileA, "utf-8")).toBe("original");
		await expect(fs.stat(fileB)).rejects.toThrow();
	});

	it("restores git checkpoints by removing newly created files, handling file-to-dir typechanges, and isolating subdirectory workspaces", async () => {
		const repo = await makeTempDir();
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test");

		const webDir = path.join(repo, "apps", "web");
		const apiDir = path.join(repo, "apps", "api");
		await fs.mkdir(webDir, { recursive: true });
		await fs.mkdir(apiDir, { recursive: true });
		await fs.writeFile(path.join(webDir, "index.ts"), "export const v = 1;\n", "utf-8");
		await fs.writeFile(path.join(webDir, "swap.txt"), "was a file\n", "utf-8");
		await fs.writeFile(path.join(apiDir, "notes.txt"), "initial api\n", "utf-8");
		await git(repo, "add", ".");
		await git(repo, "commit", "-m", "init");

		// Capture checkpoint scoped strictly to apps/web.
		const sessionKey = `git-subdir-${Date.now()}`;
		const cp = await captureWorkspaceCheckpoint(webDir, sessionKey, { label: "Before web edit" });
		expect(cp).not.toBeNull();
		expect(cp?.fileCount).toBe(2);

		// Mutate apps/web: modify tracked file, create new nested file, replace swap.txt with a directory.
		await fs.writeFile(path.join(webDir, "index.ts"), "export const v = 2;\n", "utf-8");
		await fs.mkdir(path.join(webDir, "generated"), { recursive: true });
		await fs.writeFile(path.join(webDir, "generated", "extra.ts"), "extra\n", "utf-8");
		await fs.rm(path.join(webDir, "swap.txt"));
		await fs.mkdir(path.join(webDir, "swap.txt"));
		await fs.writeFile(path.join(webDir, "swap.txt", "nested.txt"), "dir payload\n", "utf-8");

		// Also mutate sibling apps/api outside the workspace root.
		await fs.writeFile(path.join(apiDir, "notes.txt"), "sibling edited\n", "utf-8");

		const restored = await restoreWorkspaceCheckpoint(sessionKey, cp!.id, webDir);
		expect(restored.ok).toBe(true);

		// apps/web is restored cleanly (including removing newly created file & replacing dir with file).
		expect(await fs.readFile(path.join(webDir, "index.ts"), "utf-8")).toBe("export const v = 1;\n");
		expect(await fs.readFile(path.join(webDir, "swap.txt"), "utf-8")).toBe("was a file\n");
		await expect(fs.stat(path.join(webDir, "generated", "extra.ts"))).rejects.toThrow();
		await expect(fs.stat(path.join(webDir, "generated"))).rejects.toThrow();

		// Sibling apps/api MUST remain completely untouched!
		expect(await fs.readFile(path.join(apiDir, "notes.txt"), "utf-8")).toBe("sibling edited\n");
	});

	it("preserves pre-existing large untracked files, handles tracked-but-ignored and glob-character paths, and clears by tabId", async () => {
		const repo = await makeTempDir();
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test");

		// Tracked-but-ignored file + Next.js-style `[id]` bracket path.
		await fs.writeFile(path.join(repo, ".gitignore"), "*.secret\n", "utf-8");
		await fs.writeFile(path.join(repo, "env.secret"), "initial-secret\n", "utf-8");
		await fs.mkdir(path.join(repo, "app", "users", "[id]"), { recursive: true });
		await fs.writeFile(path.join(repo, "app", "users", "[id]", "page.tsx"), "export default 1;\n", "utf-8");
		await git(repo, "add", ".gitignore", "app/users/[id]/page.tsx");
		await git(repo, "add", "-f", "env.secret");
		await git(repo, "commit", "-m", "init");

		// Pre-existing untracked file > 2 MiB that exceeds MAX_FILE_SNAPSHOT_BYTES.
		const largeAsset = path.join(repo, "large-dataset.bin");
		await fs.writeFile(largeAsset, Buffer.alloc(2 * 1024 * 1024 + 4096, 0x41));

		const sessionKey = `session-uuid-${Date.now()}`;
		const tabId = `tab-${Date.now()}`;
		const cp = await captureWorkspaceCheckpoint(repo, sessionKey, { label: "Before edits", tabId });
		expect(cp).not.toBeNull();

		// Mutate tracked files and add a post-checkpoint file.
		await fs.writeFile(path.join(repo, "env.secret"), "changed-secret\n", "utf-8");
		await fs.writeFile(path.join(repo, "app", "users", "[id]", "page.tsx"), "export default 2;\n", "utf-8");
		const createdAfter = path.join(repo, "created-after.txt");
		await fs.writeFile(createdAfter, "temp\n", "utf-8");

		const restored = await restoreWorkspaceCheckpoint(sessionKey, cp!.id, repo);
		expect(restored.ok).toBe(true);
		expect(await fs.readFile(path.join(repo, "env.secret"), "utf-8")).toBe("initial-secret\n");
		expect(await fs.readFile(path.join(repo, "app", "users", "[id]", "page.tsx"), "utf-8")).toBe(
			"export default 1;\n",
		);
		await expect(fs.stat(createdAfter)).rejects.toThrow();
		// Pre-existing large untracked file MUST survive restore!
		expect((await fs.stat(largeAsset)).size).toBe(2 * 1024 * 1024 + 4096);

		// Clearing by tabId must evict checkpoints keyed under the session UUID.
		clearWorkspaceCheckpoints(tabId);
		expect(await listWorkspaceCheckpoints(sessionKey, repo)).toHaveLength(0);
	});

	it("returns null for non-git workspaces without explicit paths and ignores symlinks", async () => {
		const cwd = await makeTempDir();
		const outsideDir = await makeTempDir();
		const outsideFile = path.join(outsideDir, "secret.txt");
		await fs.writeFile(outsideFile, "outside", "utf-8");
		await fs.symlink(outsideFile, path.join(cwd, "link.txt"));

		const emptyCp = await captureWorkspaceCheckpoint(cwd, `empty-${Date.now()}`, { label: "Empty" });
		expect(emptyCp).toBeNull();

		const linkCp = await captureWorkspaceCheckpoint(cwd, `link-${Date.now()}`, {
			label: "Symlink",
			paths: ["link.txt"],
		});
		expect(linkCp).toBeNull();
	});

	it("captures and restores dirty, deleted, renamed, untracked, ignored, and missing-index states in linked git worktrees", async () => {
		const mainRepo = await makeTempDir();
		await git(mainRepo, "init");
		await git(mainRepo, "config", "user.email", "test@example.com");
		await git(mainRepo, "config", "user.name", "Test");

		await fs.writeFile(path.join(mainRepo, ".gitignore"), "ignored.log\n", "utf-8");
		await fs.writeFile(path.join(mainRepo, "keep.txt"), "clean-v1\n", "utf-8");
		await fs.writeFile(path.join(mainRepo, "mod.txt"), "mod-v1\n", "utf-8");
		await fs.writeFile(path.join(mainRepo, "del.txt"), "will-delete-before-cp\n", "utf-8");
		await fs.writeFile(path.join(mainRepo, "orig.txt"), "renamed-base\n", "utf-8");
		await git(mainRepo, "add", ".");
		await git(mainRepo, "commit", "-m", "initial");

		const wtParent = await makeTempDir();
		const wtDir = path.join(wtParent, "feature-wt");
		await git(mainRepo, "worktree", "add", "-b", "omp/test-wt", wtDir);

		// Mutate inside linked worktree BEFORE checkpoint:
		// 1) unstaged modification
		await fs.writeFile(path.join(wtDir, "mod.txt"), "mod-dirty-at-cp\n", "utf-8");
		// 2) unstaged deletion of tracked file
		await fs.unlink(path.join(wtDir, "del.txt"));
		// 3) staged rename + further unstaged modification (`RM` in porcelain -z)
		await git(wtDir, "mv", "orig.txt", "renamed.txt");
		await fs.writeFile(path.join(wtDir, "renamed.txt"), "renamed-and-edited-at-cp\n", "utf-8");
		// 4) untracked non-ignored file
		await fs.writeFile(path.join(wtDir, "untracked.txt"), "untracked-at-cp\n", "utf-8");
		// 5) ignored file (must never be captured or deleted by restore)
		await fs.writeFile(path.join(wtDir, "ignored.log"), "ignored-content\n", "utf-8");

		const sessionKey = `wt-session-${Date.now()}`;
		const cp = await captureWorkspaceCheckpoint(wtDir, sessionKey, { label: "Worktree turn 1" });
		expect(cp).not.toBeNull();
		expect(cp?.hasGitTree).toBe(true);
		// .gitignore, keep.txt, mod.txt, renamed.txt, untracked.txt = 5 files (del.txt removed, ignored.log ignored)
		expect(cp?.fileCount).toBe(5);

		// Now mutate everything AFTER checkpoint (including resurrecting del.txt and creating post-cp files):
		await fs.writeFile(path.join(wtDir, "keep.txt"), "mutated-clean\n", "utf-8");
		await fs.writeFile(path.join(wtDir, "mod.txt"), "mod-after-cp\n", "utf-8");
		await fs.writeFile(path.join(wtDir, "del.txt"), "resurrected-after-cp\n", "utf-8");
		await fs.unlink(path.join(wtDir, "renamed.txt"));
		await fs.writeFile(path.join(wtDir, "orig.txt"), "recreated-orig\n", "utf-8");
		await fs.writeFile(path.join(wtDir, "untracked.txt"), "untracked-mutated\n", "utf-8");
		await fs.writeFile(path.join(wtDir, "post-cp.txt"), "delete-me\n", "utf-8");
		await fs.writeFile(path.join(wtDir, "ignored.log"), "ignored-updated\n", "utf-8");

		// Ensure the worktree's real git index was NOT corrupted by capture.
		const realStatusBeforeRestore = await git(wtDir, "status", "--porcelain=v1");
		expect(realStatusBeforeRestore).toContain("R");

		const restored = await restoreWorkspaceCheckpoint(sessionKey, cp!.id, wtDir);
		expect(restored.ok).toBe(true);

		expect(await fs.readFile(path.join(wtDir, "keep.txt"), "utf-8")).toBe("clean-v1\n");
		expect(await fs.readFile(path.join(wtDir, "mod.txt"), "utf-8")).toBe("mod-dirty-at-cp\n");
		expect(await fs.readFile(path.join(wtDir, "renamed.txt"), "utf-8")).toBe("renamed-and-edited-at-cp\n");
		expect(await fs.readFile(path.join(wtDir, "untracked.txt"), "utf-8")).toBe("untracked-at-cp\n");
		expect(await fs.readFile(path.join(wtDir, "ignored.log"), "utf-8")).toBe("ignored-updated\n");
		await expect(fs.stat(path.join(wtDir, "del.txt"))).rejects.toThrow();
		await expect(fs.stat(path.join(wtDir, "orig.txt"))).rejects.toThrow();
		await expect(fs.stat(path.join(wtDir, "post-cp.txt"))).rejects.toThrow();
	});

	it("falls back cleanly when .git/index does not exist yet (unborn or removed index)", async () => {
		const repo = await makeTempDir();
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test");

		// Unborn repo with no commits and no `.git/index` yet, only an untracked file.
		await fs.writeFile(path.join(repo, "draft.txt"), "v1\n", "utf-8");
		const unbornSession = `unborn-${Date.now()}`;
		const cp1 = await captureWorkspaceCheckpoint(repo, unbornSession, { label: "Unborn" });
		expect(cp1).not.toBeNull();
		expect(cp1?.fileCount).toBe(1);

		await fs.writeFile(path.join(repo, "draft.txt"), "v2\n", "utf-8");
		await fs.writeFile(path.join(repo, "extra.txt"), "remove\n", "utf-8");
		expect((await restoreWorkspaceCheckpoint(unbornSession, cp1!.id, repo)).ok).toBe(true);
		expect(await fs.readFile(path.join(repo, "draft.txt"), "utf-8")).toBe("v1\n");
		await expect(fs.stat(path.join(repo, "extra.txt"))).rejects.toThrow();

		// Commit, then delete `.git/index` manually to verify `git read-tree HEAD` fallback.
		await git(repo, "add", "draft.txt");
		await git(repo, "commit", "-m", "commit draft");
		const indexPath = (await git(repo, "rev-parse", "--git-path", "index")).trim();
		await fs.rm(path.resolve(repo, indexPath), { force: true });
		await fs.writeFile(path.join(repo, "draft.txt"), "dirty-without-index\n", "utf-8");

		const cp2 = await captureWorkspaceCheckpoint(repo, unbornSession, { label: "Missing index" });
		expect(cp2).not.toBeNull();
		expect(cp2?.fileCount).toBe(1);
		await fs.writeFile(path.join(repo, "draft.txt"), "clobbered\n", "utf-8");
		expect((await restoreWorkspaceCheckpoint(unbornSession, cp2!.id, repo)).ok).toBe(true);
		expect(await fs.readFile(path.join(repo, "draft.txt"), "utf-8")).toBe("dirty-without-index\n");
	});

	it("verifies git read-tree BEFORE removing post-checkpoint files so an unreadable tree never wipes the workspace", async () => {
		const repo = await makeTempDir();
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test");

		await fs.writeFile(path.join(repo, "base.txt"), "v1\n", "utf-8");
		await git(repo, "add", "base.txt");
		await git(repo, "commit", "-m", "init");

		// Mutate working tree so the checkpoint captures an unreachable orphan tree object.
		await fs.writeFile(path.join(repo, "base.txt"), "v2-dirty\n", "utf-8");
		const sessionKey = `pruned-tree-${Date.now()}`;
		const cp = await captureWorkspaceCheckpoint(repo, sessionKey, { label: "Orphan tree" });
		expect(cp?.hasGitTree).toBe(true);

		// Create a post-checkpoint file that restore would normally delete.
		const postFile = path.join(repo, "keep-me-if-restore-fails.txt");
		await fs.writeFile(postFile, "must survive failed restore\n", "utf-8");

		// Prune all unreachable loose objects (including the orphan checkpoint tree).
		await git(repo, "gc", "--prune=now");

		const restored = await restoreWorkspaceCheckpoint(sessionKey, cp!.id, repo);
		expect(restored.ok).toBe(false);
		// Because `git read-tree <treeOid>` ran BEFORE unlinking, post-checkpoint files are untouched!
		expect(await fs.readFile(postFile, "utf-8")).toBe("must survive failed restore\n");
		expect(await fs.readFile(path.join(repo, "base.txt"), "utf-8")).toBe("v2-dirty\n");
	});
});
