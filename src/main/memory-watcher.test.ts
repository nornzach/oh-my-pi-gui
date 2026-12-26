import { EventEmitter } from "node:events";
import type { FSWatcher, Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcMemoryChange } from "../shared/ipc-types";
import { MemoryWatcher } from "./memory-watcher";

const tempDirs: string[] = [];
const watchers: MemoryWatcher[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mem-watch-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (watchers.length > 0) {
		watchers.pop()?.stop();
	}
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("MemoryWatcher", () => {
	it("debounces bursts across managed-skills and memories into one change and ignores duplicate start()", async () => {
		const root = await makeTempDir();
		const skillsDir = path.join(root, "managed-skills");
		const memAlpha = path.join(root, "memories", "project-alpha");
		await fs.mkdir(skillsDir, { recursive: true });
		await fs.mkdir(memAlpha, { recursive: true });

		const watcher = new MemoryWatcher(root, 60);
		watchers.push(watcher);
		const changes: IpcMemoryChange[] = [];
		const { promise: firstChange, resolve: onFirst } = Promise.withResolvers<IpcMemoryChange>();
		watcher.onChange = change => {
			changes.push(change);
			onFirst(change);
		};

		watcher.start();
		// Second start() must be a no-op (no leaked duplicate watcher).
		watcher.start();
		// Give chokidar a moment to arm native listeners.
		await new Promise(resolve => setTimeout(resolve, 150));

		await fs.writeFile(path.join(skillsDir, "test.md"), "v1", "utf-8");
		await fs.writeFile(path.join(memAlpha, "notes.md"), "v1", "utf-8");

		const change = await Promise.race([
			firstChange,
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Timed out waiting for watcher")), 3000)),
		]);
		expect(change.skills).toBe(true);
		expect(change.memoryRoots).toContain("project-alpha");

		// Wait to ensure no duplicate second flush from a leaked watcher.
		await new Promise(resolve => setTimeout(resolve, 150));
		expect(changes).toHaveLength(1);
	});

	it("stop() cancels pending debounced notifications and clears buffered changes", async () => {
		const root = await makeTempDir();
		const memDir = path.join(root, "memories", "proj-stop");
		await fs.mkdir(memDir, { recursive: true });

		const watcher = new MemoryWatcher(root, 200);
		watchers.push(watcher);
		const changes: IpcMemoryChange[] = [];
		watcher.onChange = change => changes.push(change);

		watcher.start();
		await new Promise(resolve => setTimeout(resolve, 120));
		await fs.writeFile(path.join(memDir, "summary.md"), "hello", "utf-8");
		// Stop before the 200ms settle window expires.
		await new Promise(resolve => setTimeout(resolve, 40));
		watcher.stop();

		await new Promise(resolve => setTimeout(resolve, 260));
		expect(changes).toEqual([]);
	});

	it("ignores sibling directories outside managed-skills and memories", async () => {
		const root = await makeTempDir();
		const skillsDir = path.join(root, "managed-skills");
		const memoriesDir = path.join(root, "memories");
		const unrelated = path.join(root, "other");
		await fs.mkdir(skillsDir, { recursive: true });
		await fs.mkdir(memoriesDir, { recursive: true });
		await fs.mkdir(unrelated, { recursive: true });

		const watcher = new MemoryWatcher(root, 40);
		watchers.push(watcher);
		const changes: IpcMemoryChange[] = [];
		watcher.onChange = change => changes.push(change);

		watcher.start();
		await new Promise(resolve => setTimeout(resolve, 120));
		await fs.writeFile(path.join(unrelated, "ignore.txt"), "nope", "utf-8");
		await new Promise(resolve => setTimeout(resolve, 150));

		expect(changes).toEqual([]);
	});

	it("checks containment before lstatSync during darwin startup replay and emits fallback refresh on null filename", async () => {
		const root = await makeTempDir();
		const skillsDir = path.join(root, "managed-skills");
		const memBeta = path.join(root, "memories", "project-beta");
		await fs.mkdir(skillsDir, { recursive: true });
		await fs.mkdir(memBeta, { recursive: true });

		const captured: { listener: ((eventType: string, filename: string | null) => void) | null } = { listener: null };
		const fakeWatcher = Object.assign(new EventEmitter(), {
			close: vi.fn(),
			ref: vi.fn(),
			unref: vi.fn(),
		}) as unknown as FSWatcher;
		const watchFn = vi.fn(
			(_dir: unknown, _opts: unknown, listener: (eventType: string, filename: string | null) => void) => {
				captured.listener = listener;
				return fakeWatcher;
			},
		);
		const lstatPaths: string[] = [];
		const lstatSyncFn = vi.fn((targetPath: string) => {
			lstatPaths.push(String(targetPath));
			return {
				isSymbolicLink: () => false,
				isDirectory: () => false,
				mtimeMs: Date.now() + 1000,
			} as unknown as Stats;
		});

		const watcher = new MemoryWatcher(root, 20, {
			watchFn: watchFn as never,
			lstatSyncFn: lstatSyncFn as never,
			platform: "darwin",
		});
		watchers.push(watcher);
		const changes: IpcMemoryChange[] = [];
		watcher.onChange = change => changes.push(change);

		watcher.start();
		expect(watchFn).toHaveBeenCalledOnce();
		// Only startup symlink checks for managed-skills & memories should have called lstatSync so far.
		lstatPaths.length = 0;

		// Emit an event for an unrelated ~/.omp/agent file during the 500ms replay window: must NEVER call lstatSync.
		captured.listener?.("change", path.join("sessions", "proj", "big.jsonl"));
		expect(lstatPaths).toEqual([]);

		// Emit a null filename event: must schedule a conservative fallback refresh instead of returning early.
		captured.listener?.("rename", null);
		await expect.poll(() => changes.length, { timeout: 1000 }).toBe(1);
		expect(changes[0]).toEqual({ skills: true, memoryRoots: ["project-beta"] });
	});

	it("falls back to chokidar when managed-skills or memories is a symlink and detects writes through the symlink", async () => {
		const root = await makeTempDir();
		const externalSkills = await makeTempDir();
		const memoriesDir = path.join(root, "memories");
		await fs.mkdir(memoriesDir, { recursive: true });
		await fs.symlink(externalSkills, path.join(root, "managed-skills"));

		const watchFn = vi.fn();
		const watcher = new MemoryWatcher(root, 40, {
			watchFn: watchFn as never,
			platform: "darwin",
		});
		watchers.push(watcher);
		const changes: IpcMemoryChange[] = [];
		watcher.onChange = change => changes.push(change);

		watcher.start();
		// Native fs.watch must NOT be used when a watched root is a symlink.
		expect(watchFn).not.toHaveBeenCalled();

		await new Promise(resolve => setTimeout(resolve, 200));
		await fs.writeFile(path.join(externalSkills, "linked-skill.md"), "hello symlink", "utf-8");
		await expect.poll(() => changes.some(c => c.skills), { timeout: 4000 }).toBe(true);
	});
});
