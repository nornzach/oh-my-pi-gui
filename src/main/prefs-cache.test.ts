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

function readDiskData<T extends Record<string, unknown>>(filePath: string): T {
	const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
	expect(raw.schemaVersion).toBe(1);
	expect(typeof raw.updatedAt).toBe("number");
	return raw.data as T;
}

async function readDiskDataAsync<T extends Record<string, unknown>>(filePath: string): Promise<T> {
	const raw = JSON.parse(await fsp.readFile(filePath, "utf8")) as Record<string, unknown>;
	expect(raw.schemaVersion).toBe(1);
	expect(typeof raw.updatedAt).toBe("number");
	return raw.data as T;
}

async function listSorted(dir: string): Promise<string[]> {
	return (await fsp.readdir(dir)).sort();
}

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

		// Mutating a single field triggers a debounced async atomic write with `.last-good` backup.
		cache.set("captionColors", { color: "#ffffff", symbolColor: "#0d0d0d" });
		await expect
			.poll(
				async () => {
					const raw = JSON.parse(await fsp.readFile(filePath, "utf8")) as {
						schemaVersion?: number;
						data?: { captionColors?: unknown };
					};
					return raw.schemaVersion === 1 ? raw.data?.captionColors : undefined;
				},
				{ timeout: 1000 },
			)
			.toEqual({ color: "#ffffff", symbolColor: "#0d0d0d" });
		await expect
			.poll(() => listSorted(dir), { timeout: 1000 })
			.toEqual(["window-state.json", "window-state.json.last-good"]);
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
		await expect.poll(() => fs.existsSync(`${filePath}.last-good`), { timeout: 1000 }).toBe(true);

		const onDisk = await readDiskDataAsync<Record<string, unknown>>(filePath);
		expect(onDisk).toEqual({
			displayPreferences: { showTokenUsage: false, hideThinkingBlock: true },
			gui: { panelWidth: 460 },
		});
		// Atomic rename leaves zero temp files behind.
		expect(await listSorted(dir)).toEqual(["prefs.json", "prefs.json.last-good"]);

		// Deleting a nested key persists cleanly.
		cache.delete("displayPreferences.hideThinkingBlock");
		expect(cache.has("displayPreferences.hideThinkingBlock")).toBe(false);
		await cache.flush();
		const afterDelete = await readDiskDataAsync<Record<string, unknown>>(filePath);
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
		const saved = readDiskData<Record<string, unknown>>(filePath);
		expect(saved).toEqual({
			lastProject: "/work/demo",
			tabLayouts: [{ tabs: [{ cwd: "/work/demo" }], activeIndex: 0 }],
		});
		expect(await listSorted(dir)).toEqual(["prefs.json", "prefs.json.last-good"]);
	});

	it("shares one coherent cache across callers for the same store name and flushes all on quit", async () => {
		const dir = await makeTempDir();
		const isolatedFile = path.join(dir, "prefs.json");
		const writer = getSharedStoreCache<{ language?: string }>("prefs-shared-test", {
			debounceMs: 10_000,
			filePath: isolatedFile,
		});
		const reader = getSharedStoreCache<{ language?: string }>("prefs-shared-test");
		expect(reader).toBe(writer);

		writer.set("language", "ko");
		expect(reader.get("language")).toBe("ko");

		flushAllPrefsCachesSync();
		expect(writer.path).toBe(isolatedFile);
		const onDisk = await readDiskDataAsync<{ language?: string }>(writer.path!);
		expect(onDisk.language).toBe("ko");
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
		expect(readDiskData<{ theme?: string }>(filePath)).toEqual({ theme: "fresh-theme" });

		// Release the superseded async write — epoch guard + synchronous rename must discard it.
		releaseWrite.resolve();
		await flushPromise;

		expect(await readDiskDataAsync<{ theme?: string }>(filePath)).toEqual({ theme: "fresh-theme" });
		expect(await listSorted(dir)).toEqual(["prefs.json", "prefs.json.last-good"]);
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
						const raw = JSON.parse(await fsp.readFile(filePath, "utf8")) as {
							schemaVersion?: number;
							data?: { fontSize?: number };
						};
						return raw.schemaVersion === 1 ? raw.data?.fontSize : undefined;
					} catch {
						return undefined;
					}
				},
				{ timeout: 2000 },
			)
			.toBe(16);

		expect(renameCalls).toBe(3);
		await expect.poll(async () => listSorted(dir), { timeout: 1000 }).toEqual(["prefs.json", "prefs.json.last-good"]);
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
		expect(await readDiskDataAsync<{ language?: string }>(filePath)).toEqual({ language: "ja" });
		expect(await listSorted(dir)).toEqual(["prefs.json", "prefs.json.last-good"]);
	});

	it("preserves newer schemaVersion: 99 prefs untouched and routes async & sync writes to .v1.json sidecar (M9)", async () => {
		const dir = await makeTempDir();
		const filePath = path.join(dir, "prefs.json");
		const sidecarPath = path.join(dir, "prefs.v1.json");
		const futurePayload = `${JSON.stringify(
			{
				schemaVersion: 99,
				updatedAt: 1_900_000_000_000,
				data: { language: "fr", futureFlag: true },
			},
			null,
			2,
		)}\n`;
		await fsp.writeFile(filePath, futurePayload, "utf8");

		const cache = new MainPrefsCache<{ language?: string; fontSize?: number }>(filePath, { debounceMs: 15 });
		// Starts clean on v1 sidecar without touching the newer primary file.
		expect(cache.get("language")).toBeUndefined();
		expect(cache.activeWritePath).toBe(sidecarPath);

		// Async debounced write routes to .v1.json + .v1.json.last-good.
		cache.set("language", "en");
		await cache.flush();
		expect(await fsp.readFile(filePath, "utf8")).toBe(futurePayload);
		expect(await readDiskDataAsync<{ language?: string }>(sidecarPath)).toEqual({ language: "en" });
		expect(fs.existsSync(`${sidecarPath}.last-good`)).toBe(true);
		expect((await fsp.readdir(dir)).some(name => name.includes(".corrupt"))).toBe(false);

		// Sync flush also routes to .v1.json while preserving the primary byte-for-byte.
		cache.set("fontSize", 17);
		cache.flushSync();
		expect(await fsp.readFile(filePath, "utf8")).toBe(futurePayload);
		expect(readDiskData<{ language?: string; fontSize?: number }>(sidecarPath)).toEqual({
			language: "en",
			fontSize: 17,
		});

		// Re-opening reads back the v1 sidecar cleanly.
		const reopened = new MainPrefsCache<{ language?: string; fontSize?: number }>(filePath);
		expect(reopened.get("language")).toBe("en");
		expect(reopened.get("fontSize")).toBe(17);
		expect(await fsp.readFile(filePath, "utf8")).toBe(futurePayload);
	});

	it("recovers automatically from .last-good when primary prefs.json is corrupted (M9)", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "prefs.json");
		const writer = getSharedStoreCache<{ language?: string; fontSize?: number }>("prefs-recover-test", {
			debounceMs: 10_000,
			filePath: targetPath,
		});
		writer.set("language", "zh");
		writer.set("fontSize", 15);
		writer.flushSync();

		expect(fs.existsSync(`${targetPath}.last-good`)).toBe(true);

		// Corrupt the primary file to simulate a sudden power loss mid-write.
		await fsp.writeFile(targetPath, "{ truncated-corrupt", "utf8");
		resetSharedStoreCachesForTest();

		// Re-opening through getSharedStoreCache must NOT crash in electron-store and must recover from .last-good.
		const recovered = getSharedStoreCache<{ language?: string; fontSize?: number }>("prefs-recover-test", {
			filePath: targetPath,
		});
		expect(recovered.get("language")).toBe("zh");
		expect(recovered.get("fontSize")).toBe(15);
	});
});
