import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const { trashItemMock } = vi.hoisted(() => ({
	trashItemMock: vi.fn(async (_target: string) => {}),
}));
vi.mock("electron", () => ({
	shell: {
		trashItem: trashItemMock,
	},
}));

import { gitDiscard, gitStage, gitStatusDetailed, gitUnstage } from "./git-ops";
import { deletePromptTemplate, listPromptTemplates, savePromptTemplate } from "./prompt-templates";
import { createWorkspaceEntry, deleteWorkspaceEntry, renameWorkspaceEntry } from "./workspace-fs-crud";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix = "omp-sec-test-"): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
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
	trashItemMock.mockClear();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("prompt-templates security hardening", () => {
	it("rejects symlinked .omp/prompts directories and symlinked template files", async () => {
		const cwd = await makeTempDir();
		const outside = await makeTempDir("omp-outside-");
		await fs.writeFile(path.join(outside, "pwn.md"), "secret", "utf-8");
		await fs.mkdir(path.join(cwd, ".omp"), { recursive: true });
		await fs.symlink(outside, path.join(cwd, ".omp", "prompts"));

		const saved = await savePromptTemplate(cwd, {
			name: "evil",
			scope: "project",
			body: "overwrite",
		});
		expect(saved.ok).toBe(false);

		const deleted = await deletePromptTemplate(cwd, "project", "pwn");
		expect(deleted.ok).toBe(false);
		expect(await fs.readFile(path.join(outside, "pwn.md"), "utf-8")).toBe("secret");
	});

	it("preserves unknown frontmatter, JSON-quoted escapes, literal --- bodies, exact case-only renames, and refuses rename clobber", async () => {
		const cwd = await makeTempDir();
		const promptsDir = path.join(cwd, ".omp", "prompts");
		await fs.mkdir(promptsDir, { recursive: true });
		// Seed a template with extra custom YAML frontmatter fields.
		await fs.writeFile(
			path.join(promptsDir, "Review.md"),
			"---\ndescription: Initial\nmodel: claude-sonnet-4\ntags: [security, diff]\n---\nBody\n",
			"utf-8",
		);

		const renamed = await savePromptTemplate(cwd, {
			previousName: "Review.md",
			name: "review",
			scope: "project",
			description: 'Check "quoted" args: ok',
			argumentHint: "<file>",
			body: "---\nNot frontmatter\n---\nBody text",
		});
		expect(renamed.ok).toBe(true);

		const entriesOnDisk = await fs.readdir(promptsDir);
		expect(entriesOnDisk).toEqual(["review.md"]);
		const rawSaved = await fs.readFile(path.join(promptsDir, "review.md"), "utf-8");
		expect(rawSaved).toContain("model: claude-sonnet-4");
		expect(rawSaved).toContain("tags: [security, diff]");

		const templates = (await listPromptTemplates(cwd)).filter(item => item.scope === "project");
		expect(templates).toHaveLength(1);
		expect(templates[0]?.name).toBe("review");
		expect(templates[0]?.description).toBe('Check "quoted" args: ok');
		expect(templates[0]?.body).toBe("---\nNot frontmatter\n---\nBody text");

		// Rename must refuse clobbering an existing distinct template.
		await savePromptTemplate(cwd, { name: "other", scope: "project", body: "keep me" });
		const clobber = await savePromptTemplate(cwd, {
			previousName: "review",
			name: "other",
			scope: "project",
			body: "overwrite",
		});
		expect(clobber.ok).toBe(false);
	});
});

describe("workspace-fs-crud security hardening", () => {
	it("handles symlinked workspace roots, refuses clobbering, existing directories, self-nesting, and symlink dereferencing", async () => {
		const realWorkspace = await makeTempDir("omp-ws-real-");
		const linkContainer = await makeTempDir("omp-ws-link-");
		const symlinkWorkspace = path.join(linkContainer, "ws-link");
		await fs.symlink(realWorkspace, symlinkWorkspace);

		const created = await createWorkspaceEntry(symlinkWorkspace, "nested/hello.txt", "file");
		expect(created.ok).toBe(true);

		// Creating an already-existing directory must fail instead of succeeding silently.
		const dupDir = await createWorkspaceEntry(symlinkWorkspace, "nested", "directory");
		expect(dupDir.ok).toBe(false);

		// Renaming a directory into itself must be rejected without creating nested subdirectories.
		const selfNest = await renameWorkspaceEntry(symlinkWorkspace, "nested", "nested/deep/moved");
		expect(selfNest.ok).toBe(false);
		await expect(fs.stat(path.join(realWorkspace, "nested", "deep"))).rejects.toThrow();

		const existing = await createWorkspaceEntry(symlinkWorkspace, "nested/other.txt", "file");
		expect(existing.ok).toBe(true);

		// Rename must refuse silently overwriting a distinct existing file.
		const clobber = await renameWorkspaceEntry(symlinkWorkspace, "nested/hello.txt", "nested/other.txt");
		expect(clobber.ok).toBe(false);

		// Deleting a symlink inside workspace must pass the symlink path itself, not the outside target.
		const outside = await makeTempDir("omp-ws-out-");
		const outsideFile = path.join(outside, "keep-me.txt");
		await fs.writeFile(outsideFile, "untouched", "utf-8");
		const insideLink = path.join(realWorkspace, "escape-link.txt");
		await fs.symlink(outsideFile, insideLink);

		const deleted = await deleteWorkspaceEntry(symlinkWorkspace, "escape-link.txt");
		expect(deleted.ok).toBe(true);
		expect(trashItemMock).toHaveBeenCalledTimes(1);
		expect(trashItemMock).toHaveBeenCalledWith(path.join(await fs.realpath(realWorkspace), "escape-link.txt"));
	});
});

describe("git-ops security & porcelain hardening", () => {
	it("rejects .git discard bypasses and treats empty stage/unstage lists as no-ops", async () => {
		const repo = await makeTempDir("omp-git-sec-");
		await git(repo, "init");
		await git(repo, "config", "user.email", "test@example.com");
		await git(repo, "config", "user.name", "Test");
		await fs.writeFile(path.join(repo, "a.txt"), "one\n", "utf-8");
		await git(repo, "add", "a.txt");
		await git(repo, "commit", "-m", "init");

		// Untracked symlinks targeting .git/config or traversing .git, plus uppercase .GIT/config, must be rejected.
		await fs.symlink(path.join(repo, ".git", "config"), path.join(repo, "dotgit-link"));
		const linkDiscard = await gitDiscard(repo, "dotgit-link", true);
		expect(linkDiscard.ok).toBe(false);
		expect(trashItemMock).not.toHaveBeenCalled();

		await fs.symlink(path.join(repo, ".git"), path.join(repo, "dotgit-dir-link"));
		const linkDirDiscard = await gitDiscard(repo, "dotgit-dir-link/config", true);
		expect(linkDirDiscard.ok).toBe(false);
		expect(trashItemMock).not.toHaveBeenCalled();

		const upperDiscard = await gitDiscard(repo, ".GIT/config", true);
		expect(upperDiscard.ok).toBe(false);
		expect(trashItemMock).not.toHaveBeenCalled();

		// Explicit empty arrays must NOT stage or unstage everything.
		await fs.writeFile(path.join(repo, "a.txt"), "two\n", "utf-8");
		const emptyStage = await gitStage(repo, []);
		expect(emptyStage.ok).toBe(true);
		const afterEmptyStage = await gitStatusDetailed(repo);
		expect(afterEmptyStage.staged).toHaveLength(0);
		expect(afterEmptyStage.unstaged.map(e => e.path)).toContain("a.txt");

		await gitStage(repo, ["a.txt"]);
		const emptyUnstage = await gitUnstage(repo, []);
		expect(emptyUnstage.ok).toBe(true);
		const afterEmptyUnstage = await gitStatusDetailed(repo);
		expect(afterEmptyUnstage.staged.map(e => e.path)).toEqual(["a.txt"]);
	});
});
