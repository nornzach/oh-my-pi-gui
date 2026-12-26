import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
	flushAllPrefsCachesSync,
	getSharedStoreCache,
	MainPrefsCache,
	resetSharedStoreCachesForTest,
} from "./prefs-cache";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-prefs-cache-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	resetSharedStoreCachesForTest();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await fsp.rm(dir, { recursive: true, force: true });
	}
});

describe("MainPrefsCache", () => {
	it("loads from disk once and serves subsequent reads from O(1) memory until reloadFromDisk()", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "prefs.json");
		await fsp.writeFile(filePath, JSON.stringify({ language: "en", fontSize: 14 }), "utf8");

		const cache = new MainPrefsCache<{ language?: string; fontSize?: number; extra?: string }>(filePath, {
			debounceMs: 30,
		});
		expect(cache.get("language")).toBe("en");
		expect(cache.get("fontSize")).toBe(14);
		expect(cache.has("language")).toBe(true);
		expect(cache.has("extra")).toBe(false);
		expect(cache.get("extra", "fallback")).toBe("fallback");

		// Externally rewrite disk: cached reads must NOT hit disk.
		await fsp.writeFile(filePath, JSON.stringify({ language: "zh", fontSize: 18 }), "utf8");
		expect(cache.get("language")).toBe("en");
		expect(cache.get("fontSize")).toBe(14);

		// Explicit reload picks up external edits.
		cache.reloadFromDisk();
		expect(cache.get("language")).toBe("zh");
		expect(cache.get("fontSize")).toBe(18);
	});

	it("skips no-op writes via deep equality without touching disk", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "window-state.json");
		const initial = { captionColors: { color: "#1f1f1f", symbolColor: "#ececec" } };
		await fsp.writeFile(filePath, JSON.stringify(initial), "utf8");
		const past = new Date(Date.now() - 10_000);
		await fsp.utimes(filePath, past, past);
		const mtimeBefore = (await fsp.stat(filePath)).mtimeMs;

		const cache = new MainPrefsCache<typeof initial>(filePath, { debounceMs: 25 });
		expect(cache.get("captionColors")).toEqual(initial.captionColors);

		// Writing an identical deep-equal object is a no-op.
		cache.set("captionColors", { color: "#1f1f1f", symbolColor: "#ececec" });
		await delay(80);
		const mtimeAfterNoop = (await fsp.stat(filePath)).mtimeMs;
		expect(mtimeAfterNoop).toBe(mtimeBefore);

		// Mutating a single field triggers a debounced async atomic write.
		cache.set("captionColors", { color: "#ffffff", symbolColor: "#0d0d0d" });
		await expect
			.poll(async () => JSON.parse(await fsp.readFile(filePath, "utf8")).captionColors, { timeout: 1000 })
			.toEqual({ color: "#ffffff", symbolColor: "#0d0d0d" });
		expect(await fsp.readdir(dir)).toEqual(["window-state.json"]);
	});

	it("coalesces rapid mutations into debounced async atomic writes and preserves dot-notation keys", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "prefs.json");

		const cache = new MainPrefsCache<Record<string, unknown>>(filePath, { debounceMs: 40 });
		cache.set("displayPreferences.showTokenUsage", false);
		cache.set("displayPreferences.hideThinkingBlock", true);
		cache.set("gui.panelWidth", 420);
		cache.set("gui.panelWidth", 460);
		// Prototype-pollution paths are ignored cleanly.
		cache.set("__proto__.polluted", true);

		// Immediately visible in memory before the debounce timer fires.
		expect(cache.get("displayPreferences")).toEqual({
			showTokenUsage: false,
			hideThinkingBlock: true,
		});
		expect(cache.get("gui.panelWidth")).toBe(460);
		expect(fs.existsSync(filePath)).toBe(false);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();

		await expect.poll(() => fs.existsSync(filePath), { timeout: 1000 }).toBe(true);

		const onDisk = JSON.parse(await fsp.readFile(filePath, "utf8")) as Record<string, unknown>;
		expect(onDisk).toEqual({
			displayPreferences: { showTokenUsage: false, hideThinkingBlock: true },
			gui: { panelWidth: 460 },
		});
		// Atomic rename leaves zero temp files behind.
		expect(await fsp.readdir(dir)).toEqual(["prefs.json"]);

		// Deleting a nested key persists cleanly.
		cache.delete("displayPreferences.hideThinkingBlock");
		expect(cache.has("displayPreferences.hideThinkingBlock")).toBe(false);
		await cache.flush();
		const afterDelete = JSON.parse(await fsp.readFile(filePath, "utf8")) as Record<string, unknown>;
		expect(afterDelete.displayPreferences).toEqual({ showTokenUsage: false });
	});

	it("guarantees immediate durability on flushSync() before debounce expires", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "prefs.json");

		// Long debounce to ensure flushSync() — not the timer — performs the write.
		const cache = new MainPrefsCache<{ lastProject?: string; tabLayouts?: unknown[] }>(filePath, {
			debounceMs: 10_000,
		});
		cache.set("lastProject", "/work/demo");
		cache.set("tabLayouts", [{ tabs: [{ cwd: "/work/demo" }], activeIndex: 0 }]);
		expect(fs.existsSync(filePath)).toBe(false);

		cache.flushSync();
		expect(fs.existsSync(filePath)).toBe(true);
		const saved = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
		expect(saved).toEqual({
			lastProject: "/work/demo",
			tabLayouts: [{ tabs: [{ cwd: "/work/demo" }], activeIndex: 0 }],
		});
		expect(await fsp.readdir(dir)).toEqual(["prefs.json"]);
	});

	it("shares one coherent cache across callers for the same store name and flushes all on quit", async () => {
		const dir = await makeTempDir();
		const originalHome = process.env.HOME;
		process.env.HOME = dir;
		try {
			const writer = getSharedStoreCache<{ language?: string }>("prefs", { debounceMs: 10_000 });
			const reader = getSharedStoreCache<{ language?: string }>("prefs");
			expect(reader).toBe(writer);

			writer.set("language", "ko");
			expect(reader.get("language")).toBe("ko");

			flushAllPrefsCachesSync();
			expect(writer.path).toBeTruthy();
			const onDisk = JSON.parse(await fsp.readFile(writer.path!, "utf8")) as { language?: string };
			expect(onDisk.language).toBe("ko");
		} finally {
			resetSharedStoreCachesForTest();
			process.env.HOME = originalHome;
		}
	});

	it("never overwrites newer flushSync() state when an older async write completes later", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "prefs.json");
		const writeStarted = Promise.withResolvers<void>();
		const releaseWrite = Promise.withResolvers<void>();
		let writeCount = 0;

		const cache = new MainPrefsCache<{ theme?: string }>(filePath, {
			debounceMs: 10,
			writeFile: async (target, data, encoding) => {
				writeCount++;
				await fsp.writeFile(target, data, encoding);
				if (writeCount === 1) {
					writeStarted.resolve();
					await releaseWrite.promise;
				}
			},
		});

		cache.set("theme", "stale-theme");
		const flushPromise = cache.flush();
		await writeStarted.promise;

		// While the older async write is paused, a newer mutation + flushSync() commits synchronously.
		cache.set("theme", "fresh-theme");
		cache.flushSync();
		expect(JSON.parse(fs.readFileSync(filePath, "utf8"))).toEqual({ theme: "fresh-theme" });

		// Release the superseded async write — epoch guard + synchronous rename must discard it.
		releaseWrite.resolve();
		await flushPromise;

		expect(JSON.parse(await fsp.readFile(filePath, "utf8"))).toEqual({ theme: "fresh-theme" });
		expect(await fsp.readdir(dir)).toEqual(["prefs.json"]);
	});

	it("retries transient EPERM/EBUSY rename failures with bounded backoff and persists cleanly once lock clears", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "prefs.json");
		let renameCalls = 0;

		const cache = new MainPrefsCache<{ fontSize?: number }>(filePath, {
			debounceMs: 10,
			retryBaseDelayMs: 5,
			renameSync: (from, to) => {
				renameCalls++;
				if (renameCalls === 1) {
					throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
				}
				if (renameCalls === 2) {
					throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
				}
				fs.renameSync(from, to);
			},
		});

		cache.set("fontSize", 16);
		await expect
			.poll(
				async () => {
					try {
						return (JSON.parse(await fsp.readFile(filePath, "utf8")) as { fontSize?: number }).fontSize;
					} catch {
						return undefined;
					}
				},
				{ timeout: 2000 },
			)
			.toBe(16);

		expect(renameCalls).toBe(3);
		expect(await fsp.readdir(dir)).toEqual(["prefs.json"]);
	});

	it("caps transient EPERM retries at 5 attempts and retains dirty state for flushSync()", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "prefs.json");
		let renameCalls = 0;
		let locked = true;

		const cache = new MainPrefsCache<{ language?: string }>(filePath, {
			debounceMs: 5,
			retryBaseDelayMs: 5,
			renameSync: (from, to) => {
				renameCalls++;
				if (locked) {
					throw Object.assign(new Error("EPERM: antivirus lock"), { code: "EPERM" });
				}
				fs.renameSync(from, to);
			},
		});

		cache.set("language", "ja");
		// 1 initial attempt + 5 retries = 6 attempts total, then stops retrying.
		await expect.poll(() => renameCalls, { timeout: 2000 }).toBe(6);
		await delay(120);
		expect(renameCalls).toBe(6);
		expect(fs.existsSync(filePath)).toBe(false);

		// Once lock clears, dirty flag is still set so flushSync() succeeds immediately.
		locked = false;
		cache.flushSync();
		expect(JSON.parse(await fsp.readFile(filePath, "utf8"))).toEqual({ language: "ja" });
		expect(await fsp.readdir(dir)).toEqual(["prefs.json"]);
	});
});
