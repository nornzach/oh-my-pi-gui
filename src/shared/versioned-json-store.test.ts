import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VersionedJsonStore } from "./versioned-json-store";

describe("VersionedJsonStore (M9 downgrade-safe & atomic backup)", () => {
	const dirs: string[] = [];

	afterEach(() => {
		while (dirs.length > 0) {
			fs.rmSync(dirs.pop()!, { recursive: true, force: true });
		}
	});

	it("preserves newer-schema primary files untouched and routes older builds to a versioned sidecar", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-vjson-"));
		dirs.push(dir);
		const filePath = path.join(dir, "profile.json");

		const v2Store = new VersionedJsonStore<{ name: string; extraV2: boolean }>({
			filePath,
			currentVersion: 2,
			defaultValue: () => ({ name: "default", extraV2: true }),
		});
		v2Store.write({ name: "Prod Host", extraV2: true });
		const v2BytesBefore = fs.readFileSync(filePath, "utf8");

		// Older v1 process opens the same file -> MUST NOT overwrite or create `.corrupt`!
		const v1Store = new VersionedJsonStore<{ name: string }>({
			filePath,
			currentVersion: 1,
			defaultValue: () => ({ name: "fallback-v1" }),
		});
		const readRes = v1Store.read();
		expect(readRes.newerSchemaDetected).toBe(true);
		expect(readRes.primarySchemaVersion).toBe(2);
		expect(readRes.activeWritePath).toBe(v1Store.sidecarPath);
		expect(readRes.value).toEqual({ name: "fallback-v1" });

		const writeRes = v1Store.write({ name: "Saved in v1 sidecar" });
		expect(writeRes.bypassedPrimary).toBe(true);
		expect(writeRes.writtenPath).toBe(v1Store.sidecarPath);

		// Primary v2 file is byte-for-byte intact and no .corrupt file exists!
		expect(fs.readFileSync(filePath, "utf8")).toBe(v2BytesBefore);
		expect(fs.readdirSync(dir).some(f => f.includes(".corrupt"))).toBe(false);

		// Re-reading in v1 reads back its sidecar cleanly
		const readAgain = v1Store.read();
		expect(readAgain.source).toBe("sidecar");
		expect(readAgain.value).toEqual({ name: "Saved in v1 sidecar" });
	});

	it("recovers automatically from .last-good when primary JSON is corrupted", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-vjson-recover-"));
		dirs.push(dir);
		const filePath = path.join(dir, "prefs.json");

		const store = new VersionedJsonStore<{ theme: string }>({
			filePath,
			currentVersion: 1,
			defaultValue: () => ({ theme: "light" }),
		});
		store.write({ theme: "dark" });

		// Simulate truncated crash write on primary file
		fs.writeFileSync(filePath, "{ broken json", "utf8");

		const recovered = store.read();
		expect(recovered.source).toBe("last-good");
		expect(recovered.value).toEqual({ theme: "dark" });
	});

	it("preserves a corrupt primary file with NO .last-good untouched and routes writes to the .v1.json sidecar", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-vjson-corrupt-nolg-"));
		dirs.push(dir);
		const filePath = path.join(dir, "config.json");
		const corruptPayload = "{ truncated-or-future-format";
		fs.writeFileSync(filePath, corruptPayload, "utf8");

		const store = new VersionedJsonStore<{ mode: string }>({
			filePath,
			currentVersion: 1,
			defaultValue: () => ({ mode: "safe" }),
		});

		const readRes = store.read();
		expect(readRes.source).toBe("default");
		expect(readRes.newerSchemaDetected).toBe(false);
		expect(readRes.primarySchemaVersion).toBeNull();
		expect(readRes.activeWritePath).toBe(store.sidecarPath);
		expect(readRes.value).toEqual({ mode: "safe" });

		const writeRes = store.write({ mode: "recovered-sidecar" });
		expect(writeRes.bypassedPrimary).toBe(true);
		expect(writeRes.writtenPath).toBe(store.sidecarPath);

		// Primary corrupt file is preserved byte-for-byte untouched and sidecar holds v1 data
		expect(fs.readFileSync(filePath, "utf8")).toBe(corruptPayload);
		expect(fs.existsSync(store.sidecarPath)).toBe(true);
		expect(fs.readdirSync(dir).some(f => f.includes(".corrupt"))).toBe(false);

		const readAgain = store.read();
		expect(readAgain.source).toBe("sidecar");
		expect(readAgain.value).toEqual({ mode: "recovered-sidecar" });
	});

	it("preserves newer .last-good (schemaVersion: 99) when primary is missing and routes writes to the sidecar", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-vjson-missing-primary-"));
		dirs.push(dir);
		const filePath = path.join(dir, "state.json");
		const lastGoodPath = `${filePath}.last-good`;
		const futureLastGood = `${JSON.stringify(
			{
				schemaVersion: 99,
				updatedAt: 1_900_000_000_000,
				data: { futureOnly: true },
			},
			null,
			2,
		)}\n`;
		fs.writeFileSync(lastGoodPath, futureLastGood, "utf8");

		const store = new VersionedJsonStore<{ name: string }>({
			filePath,
			currentVersion: 1,
			defaultValue: () => ({ name: "v1-default" }),
		});

		const readRes = store.read();
		expect(readRes.newerSchemaDetected).toBe(true);
		expect(readRes.primarySchemaVersion).toBe(99);
		expect(readRes.source).toBe("default");
		expect(readRes.activeWritePath).toBe(store.sidecarPath);
		expect(readRes.value).toEqual({ name: "v1-default" });

		const writeRes = store.write({ name: "v1-sidecar" });
		expect(writeRes.bypassedPrimary).toBe(true);
		expect(writeRes.writtenPath).toBe(store.sidecarPath);

		// Primary remains absent and newer .last-good is preserved byte-for-byte untouched
		expect(fs.existsSync(filePath)).toBe(false);
		expect(fs.readFileSync(lastGoodPath, "utf8")).toBe(futureLastGood);
		expect(fs.existsSync(store.sidecarPath)).toBe(true);

		const readAgain = store.read();
		expect(readAgain.source).toBe("sidecar");
		expect(readAgain.newerSchemaDetected).toBe(true);
		expect(readAgain.value).toEqual({ name: "v1-sidecar" });
	});
});
