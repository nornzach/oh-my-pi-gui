import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BotFileWatch } from "../../shared/bot-protocol";
import { globToRegex, LocalBotFileWatcher } from "./file-watcher";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

describe("LocalBotFileWatcher & globToRegex (P2-15)", () => {
	it("anchors globToRegex at ^ so watch-relative paths do not falsely match ancestor or nested directories", () => {
		const srcTs = globToRegex("src/*.ts");
		expect(srcTs).not.toBeNull();
		expect(srcTs!.test("src/index.ts")).toBe(true);
		expect(srcTs!.test("nested/src/index.ts")).toBe(false);
		expect(srcTs!.test("docs/readme.ts")).toBe(false);

		const leadingDotSlash = globToRegex("./src/*.ts");
		expect(leadingDotSlash!.test("src/app.ts")).toBe(true);
		expect(leadingDotSlash!.test("other/src/app.ts")).toBe(false);

		const deepTs = globToRegex("**/*.ts");
		expect(deepTs!.test("root.ts")).toBe(true);
		expect(deepTs!.test("a/b/c.ts")).toBe(true);
		expect(deepTs!.test("a/b/c.js")).toBe(false);
	});

	it("matches relative to watchPath even when an ancestor folder is named 'src'", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-fw-test-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		// Parent path literally contains `/src/` so an unanchored absolute-path match would misfire on `docs/note.ts`.
		const watchDir = path.join(root, "src", "project");
		await fs.mkdir(path.join(watchDir, "src"), { recursive: true });
		await fs.mkdir(path.join(watchDir, "docs"), { recursive: true });

		const triggered: string[][] = [];
		const gotMatch = Promise.withResolvers<void>();
		const watcher = new LocalBotFileWatcher((_cfg, changed) => {
			triggered.push(changed);
			gotMatch.resolve();
		}, 60);
		cleanups.push(() => watcher.dispose());

		const watchCfg: BotFileWatch = {
			id: "fw-1",
			botId: "bot-1",
			name: "Watch src/*.ts",
			watchPath: watchDir,
			glob: "src/*.ts",
			promptTemplate: "Check TS files",
			enabled: true,
			cooldownSec: 5,
			lastFiredAt: null,
			createdAt: Date.now(),
			updatedAt: Date.now(),
		};
		watcher.sync([watchCfg]);
		// Give chokidar a moment to attach directory listeners.
		await new Promise(resolve => setTimeout(resolve, 150));

		// Write a non-matching file under docs/ (should NOT trigger even though watchDir has `/src/` in its parent path).
		await fs.writeFile(path.join(watchDir, "docs", "ignored.ts"), "export const x = 1;\n");
		await new Promise(resolve => setTimeout(resolve, 200));
		expect(triggered).toHaveLength(0);

		// Write a matching file under watchDir/src/ (SHOULD trigger).
		const matchedFile = path.join(watchDir, "src", "matched.ts");
		await fs.writeFile(matchedFile, "export const y = 2;\n");
		await Promise.race([
			gotMatch.promise,
			new Promise<void>((_r, reject) =>
				setTimeout(() => reject(new Error("Timed out waiting for file watch")), 4_000),
			),
		]);

		expect(triggered).toHaveLength(1);
		expect(triggered[0]).toContain(matchedFile);
	});
});
