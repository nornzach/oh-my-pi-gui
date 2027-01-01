import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BotOpenLoop } from "../bot-protocol";
import { BotBrainFs, isCoreBrainPromptFile } from "./brain-fs";

const tmpDirs: string[] = [];

async function makeTempBrainDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-brain-fs-test-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("BotBrainFs (Git-backed transparent brain repository)", () => {
	it("initializes default files, git history, lists files, and builds bounded core context blocks", async () => {
		const dir = await makeTempBrainDir();
		const brain = new BotBrainFs(dir);
		const init = await brain.ensureInitialized();
		expect(init.initialized).toBe(true);
		expect(init.gitAvailable).toBe(true);
		expect(init.initialCommitSha).toBeTruthy();

		const files = await brain.listFiles();
		expect(files.map(f => f.path)).toEqual([
			"ADVISOR.md",
			"MEMORY.md",
			"OPEN_LOOPS.md",
			"SLEEP_PRECOMPUTE.md",
			"SOUL.md",
			"USER.md",
		]);
		expect(files.find(f => f.path === "SOUL.md")?.protected).toBe(true);
		expect(files.find(f => f.path === "ADVISOR.md")?.protected).toBe(true);
		expect(await brain.readFile("ADVISOR.md")).toContain("Shadow Divergent & Metacognitive Peer");

		const soul = await brain.readFile("SOUL.md");
		expect(soul).toContain("Personal Chief of Staff");
		expect(soul).toContain("Conscious Reflection & Self-Evolution");
		expect(await brain.readFile("nonexistent.md")).toBeNull();

		const context = await brain.buildCoreContextBlock(8_000);
		expect(context).toContain("<brain-context>");
		expect(context).toContain('<brain-file name="SOUL.md">');
		expect(context).toContain('<brain-file name="USER.md">');
		expect(context).toContain('<brain-file name="MEMORY.md">');
		// Wave 4 (P4-11): SLEEP_PRECOMPUTE.md stays seeded on disk but is excluded from Layer-1 context block
		expect(context).not.toContain('<brain-file name="SLEEP_PRECOMPUTE.md">');
		expect(context).toContain("</brain-context>");
		expect(context.length).toBeLessThanOrEqual(8_000);
	});

	it("enforces SOUL.md protection, quarantined write blocks, secret redaction, and MEMORY.md soft line cap", async () => {
		const dir = await makeTempBrainDir();
		const brain = new BotBrainFs(dir);
		await brain.ensureInitialized();

		// Default SOUL.md overwrite must be rejected.
		await expect(brain.writeFile("SOUL.md", "# Hacked", { actor: "dream" })).rejects.toThrow(/protected/i);
		// Case-insensitive soul.md check must also reject.
		await expect(brain.writeFile("soul.md", "# Hacked", { actor: "dream" })).rejects.toThrow(/protected/i);
		// ADVISOR.md is protected just like SOUL.md: default overwrite without allowProtectedSoul is rejected,
		// external untrusted taint is rejected even with allowProtectedSoul, and privileged untainted reflection succeeds.
		await expect(brain.writeFile("ADVISOR.md", "# Unauthorized advisor", { actor: "dream" })).rejects.toThrow(
			/protected/i,
		);
		await expect(brain.writeFile("advisor.md", "# Unauthorized advisor", { actor: "dream" })).rejects.toThrow(
			/protected/i,
		);
		await expect(
			brain.writeFile("ADVISOR.md", "# Poisoned advisor", {
				actor: "chief",
				taintLevel: "external_untrusted",
				allowProtectedSoul: true,
			}),
		).rejects.toThrow(/taint|external_untrusted/i);
		const advWrite = await brain.writeFile("ADVISOR.md", "# Custom Advisor\nBe extra concise.\n", {
			actor: "chief",
			commitMessage: "brain(chief): tighten shadow advisor",
			allowProtectedSoul: true,
		});
		expect(advWrite.commitSha).toBeTruthy();
		expect(await brain.readFile("ADVISOR.md")).toContain("Be extra concise");
		// Quarantined caller cannot write SOUL.md even if allowProtectedSoul is passed.
		await expect(
			brain.writeFile("SOUL.md", "# Hacked", {
				actor: "scout",
				callerTrustZone: "quarantined",
				allowProtectedSoul: true,
			}),
		).rejects.toThrow(/quarantined/i);
		// Quarantined caller cannot write any brain file.
		await expect(
			brain.writeFile("USER.md", "# Injected", {
				actor: "scout",
				callerTrustZone: "quarantined",
			}),
		).rejects.toThrow(/quarantined/i);

		// Externally tainted caller cannot write SOUL.md even if allowProtectedSoul is passed.
		await expect(
			brain.writeFile("SOUL.md", "# Prompt-injected soul", {
				actor: "chief",
				callerTrustZone: "privileged",
				taintLevel: "external_untrusted",
				allowProtectedSoul: true,
			}),
		).rejects.toThrow(/external_untrusted/i);

		// Privileged untainted reflection or user authorization succeeds and commits.
		const soulWrite = await brain.writeFile("SOUL.md", "# Custom Soul\n- Stay sharp.\n", {
			actor: "chief",
			commitMessage: "brain(chief): refine SOUL.md after reflection",
			callerTrustZone: "privileged",
			taintLevel: "digest_metadata",
			allowProtectedSoul: true,
		});
		expect(soulWrite.commitSha).toBeTruthy();
		expect(await brain.readFile("SOUL.md")).toContain("Stay sharp.");

		// Secrets are redacted before writing to disk and git.
		await brain.writeFile("USER.md", "Token is sk-ant-api03-abcdef1234567890abcdef", {
			actor: "dream",
			commitMessage: "brain(dream): update USER.md",
		});
		const userContent = await brain.readFile("USER.md");
		expect(userContent).toContain("[REDACTED]");
		expect(userContent).not.toContain("sk-ant-api03");

		// MEMORY.md > 200 lines succeeds with a soft guidance warning.
		const bigMemory = Array.from({ length: 215 }, (_, i) => `- Entry #${i}`).join("\n");
		const memRes = await brain.writeFile("MEMORY.md", bigMemory, {
			actor: "dream",
			commitMessage: "brain(dream): update MEMORY.md",
		});
		expect(memRes.warnings.length).toBe(1);
		expect(memRes.warnings[0]).toContain("200");
	});

	it("blocks path traversal, .git access, and symlink escapes", async () => {
		const dir = await makeTempBrainDir();
		const outsideDir = await makeTempBrainDir();
		const brain = new BotBrainFs(dir);
		await brain.ensureInitialized();

		for (const badPath of ["../escape.md", "/etc/passwd", ".git/config", "daily/../../outside.md", "a\0b.md"]) {
			await expect(brain.readFile(badPath)).rejects.toThrow();
			await expect(brain.writeFile(badPath, "x", { actor: "bot" })).rejects.toThrow();
		}

		// Symlink pointing outside brain root must be rejected.
		const outsideFile = path.join(outsideDir, "secret.txt");
		await fs.writeFile(outsideFile, "outside", "utf8");
		const symlinkPath = path.join(dir, "leak.md");
		await fs.symlink(outsideFile, symlinkPath);
		await expect(brain.readFile("leak.md")).rejects.toThrow(/escapes|symlink/i);
		await expect(brain.writeFile("leak.md", "overwrite", { actor: "bot" })).rejects.toThrow(/escapes|symlink/i);

		// P0-07: Dangling symlink pointing to non-existent file outside brain root MUST be rejected without creating target!
		const danglingOutsideTarget = path.join(outsideDir, "dangling-pwned.md");
		await fs.symlink(danglingOutsideTarget, path.join(dir, "dangling.md"));
		await expect(brain.writeFile("dangling.md", "pwned", { actor: "chief" })).rejects.toThrow(/symlink|escapes/i);
		await expect(brain.readFile("dangling.md")).rejects.toThrow(/symlink|escapes/i);
		await expect(brain.deleteFile("dangling.md")).rejects.toThrow(/symlink|escapes/i);
		await expect(fs.stat(danglingOutsideTarget)).rejects.toThrow();

		// P0-07: Dangling symlink directory pointing outside brain root MUST be rejected.
		const outsideSubDir = path.join(outsideDir, "new-outside-dir");
		await fs.symlink(outsideSubDir, path.join(dir, "escape-dir"));
		await expect(brain.writeFile("escape-dir/out.md", "pwned", { actor: "chief" })).rejects.toThrow(
			/symlink|escapes/i,
		);
		await expect(fs.stat(outsideSubDir)).rejects.toThrow();

		// P0-07: In-jail symlink targeting SOUL.md or ADVISOR.md MUST be rejected (cannot bypass protection).
		const origSoul = await brain.readFile("SOUL.md");
		await fs.symlink(path.join(dir, "SOUL.md"), path.join(dir, "notes-alias.md"));
		await expect(brain.writeFile("notes-alias.md", "# Overwritten via symlink", { actor: "chief" })).rejects.toThrow(
			/symlink|escapes/i,
		);
		await expect(brain.deleteFile("notes-alias.md")).rejects.toThrow(/symlink|escapes/i);
		expect(await brain.readFile("SOUL.md")).toBe(origSoul);

		// ADVISOR.md deletion must also be rejected as protected.
		await expect(brain.deleteFile("ADVISOR.md")).rejects.toThrow(/protected/i);
	});

	it("appends daily logs, syncs OPEN_LOOPS.md idempotently, inspects diffs, and reverts non-destructively", async () => {
		const dir = await makeTempBrainDir();
		const brain = new BotBrainFs(dir);
		const init = await brain.ensureInitialized();

		await expect(brain.appendDaily("2026-12-99-bad", "entry")).rejects.toThrow(/YYYY-MM-DD/);
		const daily1 = await brain.appendDaily("2026-12-27", "### 09:00\nReviewed Wave 1 architecture.");
		expect(daily1.path).toBe("daily/2026-12-27.md");
		expect(daily1.commitSha).toBeTruthy();

		const daily2 = await brain.appendDaily("2026-12-27", "### 14:00\nFinished unit tests.");
		expect(daily2.commitSha).toBeTruthy();
		const dailyText = await brain.readFile("daily/2026-12-27.md");
		expect(dailyText).toContain("Reviewed Wave 1 architecture.");
		expect(dailyText).toContain("Finished unit tests.");

		const sampleLoop: BotOpenLoop = {
			id: "loop-1",
			botId: "chief",
			topic: "A-MEM Zettelkasten links",
			kind: "research_idea",
			summary: "Evaluate 1-hop recall precision",
			whyItMatters: "Improves cross-session continuity",
			status: "active",
			checkIntervalMin: 720,
			nextCheckAt: Date.parse("2026-12-28T00:00:00Z"),
			lastCheckedAt: null,
			lastNotifiedAt: null,
			lastSnapshot: "Initial seed",
			ownerBotId: "chief",
			sourceRef: "chat:1",
			salience: 0.8,
			createdAt: Date.parse("2026-12-27T00:00:00Z"),
			updatedAt: Date.parse("2026-12-27T00:00:00Z"),
		};
		const sync1 = await brain.syncOpenLoopsMirror([sampleLoop]);
		expect(sync1.changed).toBe(true);
		expect(sync1.commitSha).toBeTruthy();
		// Second identical sync produces no extra commit.
		const sync2 = await brain.syncOpenLoopsMirror([sampleLoop]);
		expect(sync2.changed).toBe(false);
		expect(sync2.commitSha).toBeNull();

		const commitsBeforeRevert = await brain.listCommits(20);
		expect(commitsBeforeRevert.length).toBeGreaterThanOrEqual(4);
		const diff = await brain.diffCommit(sync1.commitSha!);
		expect(diff).toContain("OPEN_LOOPS.md");
		expect(diff).toContain("A-MEM Zettelkasten links");
		await expect(brain.diffCommit("--exec=evil")).rejects.toThrow(/Invalid git commit SHA/i);

		// Revert back to initial commit — daily/2026-12-27.md should be removed and history preserved via a new commit!
		const reverted = await brain.revertToCommit(init.initialCommitSha!);
		expect(reverted.commitSha).toBeTruthy();
		expect(await brain.readFile("daily/2026-12-27.md")).toBeNull();
		expect(await brain.readFile("OPEN_LOOPS.md")).toContain("No open loops tracked yet");

		const commitsAfterRevert = await brain.listCommits(20);
		expect(commitsAfterRevert.length).toBe(commitsBeforeRevert.length + 1);
		expect(commitsAfterRevert[0]?.message).toContain("revert brain state");
	});

	it("guards listCommits/diffCommit before initialization, degrades cleanly on corrupt .git, and never sweeps untracked files on revert", async () => {
		// 1. Uninitialized non-existent root returns [] / "" cleanly without throwing ENOENT.
		const uninitDir = path.join(os.tmpdir(), `omp-brain-uninit-${Date.now()}-${Math.random().toString(16).slice(2)}`);
		const uninitBrain = new BotBrainFs(uninitDir);
		expect(await uninitBrain.listCommits()).toEqual([]);
		expect(await uninitBrain.diffCommit("abcdef1")).toBe("");

		// 2. Corrupt .git directory degrades cleanly to plain filesystem mode.
		const corruptDir = await makeTempBrainDir();
		await fs.mkdir(path.join(corruptDir, ".git"), { recursive: true });
		await fs.writeFile(path.join(corruptDir, ".git", "HEAD"), "not-a-valid-ref", "utf8");
		const corruptBrain = new BotBrainFs(corruptDir);
		const corruptInit = await corruptBrain.ensureInitialized();
		expect(corruptInit.initialized).toBe(true);
		expect(corruptInit.gitAvailable).toBe(false);
		expect(corruptBrain.gitAvailable).toBe(false);
		const plainWrite = await corruptBrain.writeFile("USER.md", "# Updated without git\n", { actor: "chief" });
		expect(plainWrite.commitSha).toBeNull();
		expect(await corruptBrain.readFile("USER.md")).toContain("Updated without git");
		expect(await corruptBrain.listCommits()).toEqual([]);
		expect(await corruptBrain.diffCommit("abcdef1")).toBe("");

		// 3. revertToCommit stages ONLY [...toRemove, ...targetFiles] and leaves unrelated untracked files untouched.
		const dir = await makeTempBrainDir();
		const brain = new BotBrainFs(dir);
		const init = await brain.ensureInitialized();
		await brain.writeFile("USER.md", "# Changed profile\n", { actor: "dream" });
		await brain.appendDaily("2026-12-27", "Day note");

		const untrackedAbs = path.join(dir, "scratch-untracked.md");
		await fs.writeFile(untrackedAbs, "do not commit me", "utf8");

		const reverted = await brain.revertToCommit(init.initialCommitSha!);
		expect(reverted.commitSha).toBeTruthy();
		const revertDiff = await brain.diffCommit(reverted.commitSha!);
		expect(revertDiff).not.toContain("scratch-untracked.md");
		expect(await fs.readFile(untrackedAbs, "utf8")).toBe("do not commit me");
	});

	it("loads dynamic prompts/*.md modules sorted & capped (12 files / 16 KB), injects them into core context, and classifies core prompt files", async () => {
		expect(isCoreBrainPromptFile("SOUL.md")).toBe(true);
		expect(isCoreBrainPromptFile("./USER.md")).toBe(true);
		expect(isCoreBrainPromptFile("MEMORY.md")).toBe(true);
		// Wave 4 (P4-11): SLEEP_PRECOMPUTE.md is intentionally excluded from Layer-1 core prompt invalidation
		expect(isCoreBrainPromptFile("SLEEP_PRECOMPUTE.md")).toBe(false);
		expect(isCoreBrainPromptFile("prompts/01-research.md")).toBe(true);
		expect(isCoreBrainPromptFile("prompts\\nested\\02-review.md")).toBe(true);
		expect(isCoreBrainPromptFile("prompts/notes.txt")).toBe(false);
		expect(isCoreBrainPromptFile("prompts/.hidden.md")).toBe(false);
		expect(isCoreBrainPromptFile("daily/2026-12-27.md")).toBe(false);
		expect(isCoreBrainPromptFile("../prompts/evil.md")).toBe(false);

		const dir = await makeTempBrainDir();
		const brain = new BotBrainFs(dir);
		await brain.ensureInitialized();

		// Empty prompts/ returns [] and keeps core context clean without an empty section.
		expect(await brain.listPromptModules()).toEqual([]);
		expect(await brain.buildCoreContextBlock(8_000)).not.toContain("## Self-Authored Prompt Modules");

		await brain.writeFile("prompts/02-code-review.md", "- Always verify edge cases and error paths.", {
			actor: "chief",
		});
		await brain.writeFile("prompts/01-research.md", "- Cross-check primary docs before citing.", {
			actor: "chief",
		});
		await brain.writeFile("prompts/ignore-me.txt", "Not a markdown module", { actor: "chief" });

		const modules = await brain.listPromptModules();
		expect(modules.map(m => m.path)).toEqual(["prompts/01-research.md", "prompts/02-code-review.md"]);
		expect(modules.map(m => m.name)).toEqual(["01-research", "02-code-review"]);

		const ctx = await brain.buildCoreContextBlock(10_000);
		expect(ctx).toContain("## Self-Authored Prompt Modules");
		expect(ctx).toContain("Cross-check primary docs before citing.");
		expect(ctx).toContain("Always verify edge cases and error paths.");
		expect(ctx.length).toBeLessThanOrEqual(10_000);

		// Verify 12-file cap.
		const manyDir = await makeTempBrainDir();
		const manyBrain = new BotBrainFs(manyDir);
		await manyBrain.ensureInitialized();
		for (let i = 1; i <= 15; i++) {
			const idx = String(i).padStart(2, "0");
			await manyBrain.writeFile(`prompts/mod-${idx}.md`, `Rule #${idx}`, { actor: "chief" });
		}
		const cappedByCount = await manyBrain.listPromptModules();
		expect(cappedByCount).toHaveLength(12);
		expect(cappedByCount[0]?.name).toBe("mod-01");
		expect(cappedByCount[11]?.name).toBe("mod-12");

		// Verify 16 KB total byte cap.
		const bigDir = await makeTempBrainDir();
		const bigBrain = new BotBrainFs(bigDir);
		await bigBrain.ensureInitialized();
		await bigBrain.writeFile("prompts/01-huge.md", "A".repeat(12 * 1024), { actor: "chief" });
		await bigBrain.writeFile("prompts/02-huge.md", "B".repeat(10 * 1024), { actor: "chief" });
		await bigBrain.writeFile("prompts/03-never-loaded.md", "C".repeat(1024), { actor: "chief" });
		const cappedByBytes = await bigBrain.listPromptModules();
		const totalBytes = cappedByBytes.reduce((sum, mod) => sum + Buffer.byteLength(mod.content, "utf8"), 0);
		expect(totalBytes).toBeLessThanOrEqual(16 * 1024);
		expect(cappedByBytes.length).toBe(2);
		expect(cappedByBytes[1]?.content).toContain("...[truncated]");
	});

	it("deletes files atomically inside the write queue, commits deletions to git, and protects SOUL.md and quarantined boundaries", async () => {
		const dir = await makeTempBrainDir();
		const outsideDir = await makeTempBrainDir();
		const brain = new BotBrainFs(dir);
		await brain.ensureInitialized();

		// Missing file returns deleted: false cleanly.
		expect(await brain.deleteFile("prompts/nonexistent.md")).toEqual({
			deleted: false,
			path: "prompts/nonexistent.md",
			commitSha: null,
		});

		// SOUL.md deletion must ALWAYS be rejected (including case & traversal variants).
		await expect(brain.deleteFile("SOUL.md")).rejects.toThrow(/protected/i);
		await expect(brain.deleteFile("soul.md")).rejects.toThrow(/protected/i);
		await expect(brain.deleteFile("daily/../SOUL.md")).rejects.toThrow(/protected/i);

		// Quarantined caller cannot delete any file.
		await brain.writeFile("prompts/temp.md", "temporary prompt", { actor: "chief" });
		await expect(
			brain.deleteFile("prompts/temp.md", { actor: "scout", callerTrustZone: "quarantined" }),
		).rejects.toThrow(/quarantined/i);

		// Path traversal, .git, and symlink escapes are rejected.
		await expect(brain.deleteFile("../outside.md")).rejects.toThrow();
		await expect(brain.deleteFile(".git/HEAD")).rejects.toThrow();
		const outsideFile = path.join(outsideDir, "keep.txt");
		await fs.writeFile(outsideFile, "do not unlink", "utf8");
		await fs.symlink(outsideFile, path.join(dir, "evil-link.md"));
		await expect(brain.deleteFile("evil-link.md")).rejects.toThrow(/escapes/i);
		expect(await fs.readFile(outsideFile, "utf8")).toBe("do not unlink");

		// Legitimate deletion removes file from disk and commits the deletion in git history.
		const delRes = await brain.deleteFile("prompts/temp.md", {
			actor: "chief",
			commitMessage: "brain(chief): remove obsolete prompt module",
		});
		expect(delRes.deleted).toBe(true);
		expect(delRes.path).toBe("prompts/temp.md");
		expect(delRes.commitSha).toBeTruthy();
		expect(await brain.readFile("prompts/temp.md")).toBeNull();
		const diff = await brain.diffCommit(delRes.commitSha!);
		expect(diff).toContain("prompts/temp.md");

		// Second delete returns deleted: false cleanly.
		expect(await brain.deleteFile("prompts/temp.md")).toEqual({
			deleted: false,
			path: "prompts/temp.md",
			commitSha: null,
		});

		// Concurrent writes + deletes serialize cleanly without .git/index.lock collisions.
		await Promise.all([
			brain.writeFile("prompts/c1.md", "one", { actor: "chief" }),
			brain.writeFile("prompts/c2.md", "two", { actor: "chief" }),
			brain.writeFile("prompts/c3.md", "three", { actor: "chief" }),
		]);
		const concurrentResults = await Promise.all([
			brain.deleteFile("prompts/c1.md", { actor: "chief" }),
			brain.writeFile("prompts/c4.md", "four", { actor: "chief" }),
			brain.deleteFile("prompts/c2.md", { actor: "chief" }),
			brain.writeFile("prompts/c5.md", "five", { actor: "chief" }),
		]);
		expect(concurrentResults[0]?.deleted).toBe(true);
		expect(concurrentResults[0]?.commitSha).toBeTruthy();
		expect(concurrentResults[1]?.commitSha).toBeTruthy();
		expect(concurrentResults[2]?.deleted).toBe(true);
		expect(concurrentResults[2]?.commitSha).toBeTruthy();
		expect(concurrentResults[3]?.commitSha).toBeTruthy();
		expect(await brain.readFile("prompts/c1.md")).toBeNull();
		expect(await brain.readFile("prompts/c2.md")).toBeNull();
		expect(await brain.readFile("prompts/c3.md")).toBe("three");
		expect(await brain.readFile("prompts/c4.md")).toBe("four");
		expect(await brain.readFile("prompts/c5.md")).toBe("five");
	});
});
