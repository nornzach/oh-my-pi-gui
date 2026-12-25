import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deletePromptTemplate, listPromptTemplates, savePromptTemplate } from "./prompt-templates";

const tempDirs: string[] = [];
const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

async function makeTempDir(prefix = "omp-tpl-test-"): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("prompt-templates main CRUD", () => {
	it("saves, lists, renames, and deletes project-scoped prompt templates", async () => {
		const cwd = await makeTempDir();
		const created = await savePromptTemplate(cwd, {
			name: "review-pr",
			scope: "project",
			description: "Review pull requests",
			argumentHint: "<pr-number>",
			body: "Review PR {{number}} carefully.",
		});
		expect(created.ok).toBe(true);
		expect(created.template?.name).toBe("review-pr");

		const listed = await listPromptTemplates(cwd);
		const projectItems = listed.filter(item => item.scope === "project");
		expect(projectItems).toHaveLength(1);
		expect(projectItems[0]?.description).toBe("Review pull requests");
		expect(projectItems[0]?.argumentHint).toBe("<pr-number>");
		expect(projectItems[0]?.body.trim()).toBe("Review PR {{number}} carefully.");

		const renamed = await savePromptTemplate(cwd, {
			name: "pr-audit",
			previousName: "review-pr",
			scope: "project",
			description: "Audit pull requests",
			body: "Audit PR $1.",
		});
		expect(renamed.ok).toBe(true);

		const afterRename = (await listPromptTemplates(cwd)).filter(item => item.scope === "project");
		expect(afterRename.map(item => item.name)).toEqual(["pr-audit"]);

		const removed = await deletePromptTemplate(cwd, "project", "pr-audit");
		expect(removed.ok).toBe(true);
		expect((await listPromptTemplates(cwd)).filter(item => item.scope === "project")).toEqual([]);
	});

	it("rejects invalid template names and oversize bodies", async () => {
		const cwd = await makeTempDir();
		const res = await savePromptTemplate(cwd, {
			name: "../escape",
			scope: "project",
			body: "nope",
		});
		expect(res.ok).toBe(false);

		const oversize = await savePromptTemplate(cwd, {
			name: "huge",
			scope: "project",
			body: "x".repeat(520_000),
		});
		expect(oversize.ok).toBe(false);
		expect(oversize.error).toContain("limit");
	});

	it("respects PI_CODING_AGENT_DIR for user scope and rejects symlinked user prompts dir", async () => {
		const isolatedAgent = await makeTempDir("omp-agent-dir-");
		process.env.PI_CODING_AGENT_DIR = isolatedAgent;

		const saved = await savePromptTemplate(null, {
			name: "user-greeting",
			scope: "user",
			description: "Say hello",
			body: "Hello $1",
		});
		expect(saved.ok).toBe(true);
		expect(saved.template?.path).toBe(path.join(await fs.realpath(isolatedAgent), "prompts", "user-greeting.md"));

		const listed = await listPromptTemplates(null);
		expect(listed.map(item => `${item.scope}:${item.name}`)).toEqual(["user:user-greeting"]);

		expect((await deletePromptTemplate(null, "user", "user-greeting")).ok).toBe(true);

		// Replace prompts dir with a symlink pointing outside the agent dir.
		await fs.rm(path.join(isolatedAgent, "prompts"), { recursive: true, force: true });
		const outside = await makeTempDir("omp-outside-");
		await fs.symlink(outside, path.join(isolatedAgent, "prompts"));

		const symlinkSave = await savePromptTemplate(null, {
			name: "escape",
			scope: "user",
			body: "should fail",
		});
		expect(symlinkSave.ok).toBe(false);
	});

	it("handles UTF-8 BOM, non-delimiter ---- lines, YAML block sequences, skipped multiline blocks, and skips .md", async () => {
		const cwd = await makeTempDir();
		const promptsDir = path.join(cwd, ".omp", "prompts");
		await fs.mkdir(promptsDir, { recursive: true });

		// UTF-8 BOM + YAML block sequence without indentation + ---- inside body + empty .md file
		await fs.writeFile(
			path.join(promptsDir, "bom-seq.md"),
			"\uFEFF---\ndescription: >\n  multiline ignored continuation\ntags:\n- security\n- audit\n---\n\n----\nBody line",
			"utf-8",
		);
		await fs.writeFile(path.join(promptsDir, ".md"), "empty base name", "utf-8");

		const listed = (await listPromptTemplates(cwd)).filter(item => item.scope === "project");
		expect(listed.map(item => item.name)).toEqual(["bom-seq"]);
		expect(listed[0]?.body).toBe("----\nBody line");

		// Re-saving must preserve the YAML block sequence and drop the skipped description continuation cleanly.
		const updated = await savePromptTemplate(cwd, {
			name: "bom-seq",
			scope: "project",
			description: "Updated",
			body: "----\nBody line",
		});
		expect(updated.ok).toBe(true);
		const disk = await fs.readFile(path.join(promptsDir, "bom-seq.md"), "utf-8");
		expect(disk).toContain("tags:\n- security\n- audit");
		expect(disk).not.toContain("multiline ignored continuation");

		// Creating a new template (`createOnly: true`) must refuse overwriting an existing template.
		const clobber = await savePromptTemplate(cwd, {
			name: "bom-seq",
			createOnly: true,
			scope: "project",
			body: "Should not overwrite",
		});
		expect(clobber.ok).toBe(false);
		expect(clobber.error).toContain("already exists");
		expect(await fs.readFile(path.join(promptsDir, "bom-seq.md"), "utf-8")).toContain("Body line");
	});
});
