import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deletePromptTemplate, listPromptTemplates, savePromptTemplate } from "./prompt-templates";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tpl-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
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

	it("rejects invalid template names", async () => {
		const cwd = await makeTempDir();
		const res = await savePromptTemplate(cwd, {
			name: "../escape",
			scope: "project",
			body: "nope",
		});
		expect(res.ok).toBe(false);
	});
});
