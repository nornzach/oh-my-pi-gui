import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import type { IpcCustomThemes } from "../shared/ipc-types";
import {
	CustomThemesWatcher,
	deleteCustomTheme,
	readCustomThemes,
	saveCustomTheme,
	themeFileStem,
} from "./custom-themes";

test("reads every theme file in name order and reports the ones it cannot use", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-test-"));
	try {
		await fs.writeFile(path.join(dir, "midnight.json"), '{ "extends": "dark" }');
		await fs.writeFile(path.join(dir, "Broken.JSON"), "{ nope");
		await fs.writeFile(path.join(dir, "huge.json"), `"${"x".repeat(300 * 1024)}"`);
		await fs.writeFile(path.join(dir, "notes.txt"), "not a theme");
		await fs.mkdir(path.join(dir, "folder.json"));

		const { files } = await readCustomThemes(dir);
		expect(files.map(file => [file.id, file.data, file.error !== undefined])).toEqual([
			["Broken", undefined, true],
			["huge", undefined, true],
			["midnight", { extends: "dark" }, false],
		]);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("gives every file its own id and reads a linked theme", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-test-"));
	const elsewhere = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-linked-"));
	try {
		await fs.writeFile(path.join(dir, ".json"), "{}");
		await fs.writeFile(path.join(dir, "Dusk.json"), "{}");
		await fs.writeFile(path.join(elsewhere, "linked.json"), '{ "extends": "nord" }');
		await fs.symlink(path.join(elsewhere, "linked.json"), path.join(dir, "linked.json"));
		await fs.symlink(elsewhere, path.join(dir, "folder.json"));

		const { files } = await readCustomThemes(dir);
		const byName = new Map(files.map(file => [file.fileName, file]));
		expect(byName.get(".json")?.id).toBe(".json");
		expect(byName.get("linked.json")?.data).toEqual({ extends: "nord" });
		expect(byName.get("folder.json")?.error).toBeDefined();
		expect(new Set(files.map(file => file.id)).size).toBe(files.length);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
		await fs.rm(elsewhere, { recursive: true, force: true });
	}
});

test("a missing folder lists no themes", async () => {
	const dir = path.join(os.tmpdir(), `omp-themes-missing-${process.pid}-${Date.now()}`);
	expect(await readCustomThemes(dir)).toEqual({ dir, files: [] });
});

test("the watcher makes a missing folder and follows the themes added to it", async () => {
	const parent = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-test-"));
	const dir = path.join(parent, "gui", "themes");
	const watcher = new CustomThemesWatcher(dir);
	const pushes: IpcCustomThemes[] = [];
	watcher.onChange = themes => pushes.push(themes);
	try {
		await watcher.start();
		await fs.writeFile(path.join(dir, "midnight.json"), '{ "extends": "nord" }');
		await expect
			.poll(() => pushes.at(-1)?.files.map(file => file.data), { timeout: 5000 })
			.toEqual([{ extends: "nord" }]);
	} finally {
		watcher.stop();
		await fs.rm(parent, { recursive: true, force: true });
	}
});

test("a theme from the editor gets a file named after it, numbered when the name is taken", async () => {
	const dir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-test-")), "themes");
	try {
		const theme = { name: "Océan Dusk", extends: "nord", tokens: { accent: "#ff8800" } };
		expect(await saveCustomTheme(dir, { theme })).toBe("ocean-dusk.json");
		expect(await saveCustomTheme(dir, { theme })).toBe("ocean-dusk-2.json");
		expect(await saveCustomTheme(dir, { theme: { name: "海洋" } })).toBe("theme.json");
		expect(themeFileStem("CON")).toBe("con-theme");
		expect(themeFileStem("NUL")).toBe("nul-theme");
		expect(themeFileStem("COM1")).toBe("com1-theme");

		const { files } = await readCustomThemes(dir);
		expect(files.find(file => file.fileName === "ocean-dusk.json")?.data).toEqual(theme);
	} finally {
		await fs.rm(path.dirname(dir), { recursive: true, force: true });
	}
});

test("an edited theme replaces its own file, and only a file in the folder is written or trashed", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-test-"));
	try {
		await fs.writeFile(path.join(dir, "mine.json"), '{ "name": "Old" }');
		expect(await saveCustomTheme(dir, { fileName: "mine.json", theme: { name: "New" } })).toBe("mine.json");
		const savedEnvelope = JSON.parse(await fs.readFile(path.join(dir, "mine.json"), "utf8")) as {
			schemaVersion?: number;
			updatedAt?: number;
			data?: unknown;
		};
		expect(savedEnvelope.schemaVersion).toBe(1);
		expect(typeof savedEnvelope.updatedAt).toBe("number");
		expect(savedEnvelope.data).toEqual({ name: "New" });
		expect((await readCustomThemes(dir)).files.find(file => file.fileName === "mine.json")?.data).toEqual({
			name: "New",
		});

		for (const fileName of ["../escape.json", "sub/mine.json", "sub\\mine.json", ".json", "mine.txt"]) {
			await expect(saveCustomTheme(dir, { fileName, theme: {} })).rejects.toThrow("Not a theme file name");
		}
		await expect(fs.stat(path.join(path.dirname(dir), "escape.json"))).rejects.toThrow();

		// Overwriting through a symlink pointing outside the themes directory must be refused.
		const outside = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-outside-"));
		const target = path.join(outside, "target.json");
		await fs.writeFile(target, '{"secret":true}');
		await fs.symlink(target, path.join(dir, "linked-out.json"));
		await expect(saveCustomTheme(dir, { fileName: "linked-out.json", theme: { name: "Evil" } })).rejects.toThrow(
			"symlinked theme file",
		);
		expect(await fs.readFile(target, "utf8")).toBe('{"secret":true}');
		await fs.rm(outside, { recursive: true, force: true });

		const trashed: string[] = [];
		const trash = async (filePath: string) => {
			trashed.push(filePath);
		};
		await deleteCustomTheme(dir, "mine.json", trash);
		await expect(deleteCustomTheme(dir, "../mine.json", trash)).rejects.toThrow("Not a theme file name");
		expect(trashed).toEqual([path.join(dir, "mine.json")]);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("stopping the watcher before ready resolves cleanly without firing callbacks after stop", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-stop-"));
	const watcher = new CustomThemesWatcher(dir);
	let calls = 0;
	watcher.onChange = () => {
		calls += 1;
	};
	try {
		const starting = watcher.start();
		watcher.stop();
		await starting;
		await fs.writeFile(path.join(dir, "late.json"), '{"extends":"dark"}');
		await new Promise(resolve => setTimeout(resolve, 350));
		expect(calls).toBe(0);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("preserves newer schemaVersion: 99 theme files untouched and routes v1 edits to .v1.json sidecar (M9)", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-m9-"));
	try {
		const primaryPath = path.join(dir, "aurora.json");
		const sidecarPath = path.join(dir, "aurora.v1.json");
		const futureEnvelope = `${JSON.stringify(
			{
				schemaVersion: 99,
				updatedAt: 1_900_000_000_000,
				data: { name: "Aurora Future", extends: "dark", futureLayer: true },
			},
			null,
			2,
		)}\n`;
		await fs.writeFile(primaryPath, futureEnvelope, "utf8");

		// Reading an unseen future theme reports newer-schema error without modifying or renaming the file.
		const before = await readCustomThemes(dir);
		expect(before.files).toHaveLength(1);
		expect(before.files[0]?.error).toMatch(/schema version/i);
		expect(await fs.readFile(primaryPath, "utf8")).toBe(futureEnvelope);

		// Saving from v1 preserves the future primary byte-for-byte and writes to aurora.v1.json + .last-good.
		expect(
			await saveCustomTheme(dir, { fileName: "aurora.json", theme: { name: "Aurora v1", extends: "nord" } }),
		).toBe("aurora.json");
		expect(await fs.readFile(primaryPath, "utf8")).toBe(futureEnvelope);
		expect(await fs.stat(sidecarPath)).toBeTruthy();
		expect(await fs.stat(`${sidecarPath}.last-good`)).toBeTruthy();
		expect((await fs.readdir(dir)).some(name => name.includes(".corrupt"))).toBe(false);

		// readCustomThemes transparently returns the v1 sidecar data under aurora.json without duplicating aurora.v1.json.
		const after = await readCustomThemes(dir);
		expect(after.files).toHaveLength(1);
		expect(after.files[0]).toEqual({
			id: "aurora",
			fileName: "aurora.json",
			data: { name: "Aurora v1", extends: "nord" },
		});
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("recovers a saved custom theme automatically from .last-good when primary JSON is corrupted (M9)", async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-themes-recover-"));
	try {
		const theme = { name: "Forest", extends: "dark", tokens: { accent: "#22c55e" } };
		const fileName = await saveCustomTheme(dir, { theme });
		expect(fileName).toBe("forest.json");
		expect(await fs.stat(path.join(dir, "forest.json.last-good"))).toBeTruthy();

		// Simulate truncated crash write on the primary theme file.
		await fs.writeFile(path.join(dir, "forest.json"), "{ corrupted", "utf8");

		const { files } = await readCustomThemes(dir);
		expect(files).toEqual([{ id: "forest", fileName: "forest.json", data: theme }]);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});
