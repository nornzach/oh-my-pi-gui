import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test } from "vitest";
import { LogWatcher } from "./log-watcher";

test("opening logs later replays complete lines once, including split appends", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-log-test-"));
	const file = path.join(directory, "omp.test.log");
	await fs.writeFile(file, "previous run\n");
	const watcher = new LogWatcher(directory);
	const batches: string[] = [];
	watcher.onLines = lines => batches.push(...lines);
	try {
		await watcher.start();
		await fs.appendFile(file, "[info] split");
		await delay(200);
		expect(watcher.getBuffer()).toEqual([]);
		await fs.appendFile(file, " message\n[error] failed\n");
		await expect.poll(() => watcher.getBuffer()).toEqual(["[info] split message", "[error] failed"]);
		await expect.poll(() => batches).toEqual(watcher.getBuffer());
		expect(watcher.getSnapshot()).toEqual({ lines: batches, nextSequence: 2 });
	} finally {
		watcher.stop();
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("a day-old log holds no watch handle, and a new write still reaches the viewer", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-log-test-"));
	const old = path.join(directory, "omp.2026-01-01.111.log");
	await fs.writeFile(old, "finished run\n");
	const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
	await fs.utimes(old, twoDaysAgo, twoDaysAgo);
	const watchHandles = () => process.getActiveResourcesInfo().filter(kind => kind === "FSEventWrap").length;
	const before = watchHandles();
	const watcher = new LogWatcher(directory);
	try {
		await watcher.start();
		// Only the directory watcher: one handle per finished run was the leak.
		expect(watchHandles() - before).toBe(1);
		await fs.appendFile(old, "[info] woke up\n");
		await expect.poll(() => watcher.getBuffer(), { timeout: 3000 }).toEqual(["[info] woke up"]);
	} finally {
		watcher.stop();
		await fs.rm(directory, { recursive: true, force: true });
	}
});

test("ensureStarted() discovers many dated logs concurrently and is idempotent", async () => {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-log-batch-"));
	const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
	await Promise.all(
		Array.from({ length: 24 }, async (_, idx) => {
			const file = path.join(directory, `omp.2026-01-${String(idx + 1).padStart(2, "0")}.log`);
			await fs.writeFile(file, "old line\n");
			await fs.utimes(file, twoDaysAgo, twoDaysAgo);
		}),
	);
	const active = path.join(directory, "omp.active.log");
	await fs.writeFile(active, "boot\n");
	const watcher = new LogWatcher(directory);
	try {
		expect(watcher.isRunning).toBe(false);
		await Promise.all([watcher.ensureStarted(), watcher.ensureStarted()]);
		expect(watcher.isRunning).toBe(true);
		await fs.appendFile(active, "[info] ready\n");
		await expect.poll(() => watcher.getBuffer(), { timeout: 3000 }).toEqual(["[info] ready"]);
	} finally {
		watcher.stop();
		expect(watcher.isRunning).toBe(false);
		await fs.rm(directory, { recursive: true, force: true });
	}
});
