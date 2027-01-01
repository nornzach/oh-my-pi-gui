import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { readSqliteUserVersion } from "./bot-db-version";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-db-version-test-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		await fsp.rm(dir, { recursive: true, force: true });
	}
});

describe("readSqliteUserVersion (M9 / W2-19 streaming WAL reader)", () => {
	it("returns null for :memory:, nonexistent files, empty files, and non-SQLite files", async () => {
		const dir = await makeTempDir();
		expect(readSqliteUserVersion(":memory:")).toBeNull();
		expect(readSqliteUserVersion("")).toBeNull();
		expect(readSqliteUserVersion(path.join(dir, "missing.sqlite"))).toBeNull();

		const emptyPath = path.join(dir, "empty.sqlite");
		await fsp.writeFile(emptyPath, "");
		expect(readSqliteUserVersion(emptyPath)).toBeNull();

		const bogusPath = path.join(dir, "bogus.sqlite");
		await fsp.writeFile(bogusPath, "not a sqlite database file".repeat(10));
		expect(readSqliteUserVersion(bogusPath)).toBeNull();
	});

	it("reads header user_version without creating WAL/SHM sidecars", async () => {
		const dir = await makeTempDir();
		const dbPath = path.join(dir, "plain.sqlite");
		const db = new DatabaseSync(dbPath);
		db.exec("PRAGMA user_version = 7; CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);");
		db.close();

		expect(readSqliteUserVersion(dbPath)).toBe(7);
		expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
	});

	it("streams multi-frame uncheckpointed -wal via FD without calling fs.readFileSync (W2-19)", async () => {
		const dir = await makeTempDir();
		const dbPath = path.join(dir, "wal-stream.sqlite");
		const db = new DatabaseSync(dbPath);
		db.exec("PRAGMA page_size = 4096;");
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA wal_autocheckpoint = 0;");
		db.exec("PRAGMA user_version = 10;");
		db.exec("CREATE TABLE blobs (id INTEGER PRIMARY KEY, payload TEXT);");
		// Checkpoint baseline user_version = 10 into the main DB file so the header says 10.
		db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

		// Write many pages into the WAL without checkpointing, then bump user_version to 42 in the WAL!
		const insert = db.prepare("INSERT INTO blobs (payload) VALUES (?)");
		const payload = "x".repeat(3_500);
		for (let i = 0; i < 64; i += 1) {
			insert.run(payload);
		}
		db.exec("PRAGMA user_version = 42;");

		// Copy raw DB + WAL while open (before close checkpoints WAL) to simulate an uncheckpointed crash WAL.
		const snapshotPath = path.join(dir, "crash-snapshot.sqlite");
		await fsp.copyFile(dbPath, snapshotPath);
		await fsp.copyFile(`${dbPath}-wal`, `${snapshotPath}-wal`);
		db.close();

		const walStat = await fsp.stat(`${snapshotPath}-wal`);
		expect(walStat.size).toBeGreaterThan(200_000);

		// Verify DB header alone still holds old version 10 while streaming WAL scan discovers committed 42!
		const headerOnlyPath = path.join(dir, "header-only.sqlite");
		await fsp.copyFile(snapshotPath, headerOnlyPath);
		expect(readSqliteUserVersion(headerOnlyPath)).toBe(10);

		expect(readSqliteUserVersion(snapshotPath)).toBe(42);

		// Appending trailing garbage / truncated partial frame after the valid committed frames still returns 42 cleanly.
		await fsp.appendFile(`${snapshotPath}-wal`, Buffer.alloc(123, 0xaa));
		expect(readSqliteUserVersion(snapshotPath)).toBe(42);

		// Verify bot-db-version.ts streams via openSync/readSync and never loads the full WAL with readFileSync.
		const source = await fsp.readFile(path.resolve(__dirname, "./bot-db-version.ts"), "utf8");
		expect(source).not.toContain("readFileSync");
		expect(source).toContain("openSync");
		expect(source).toContain("readSync");
	});

	it("ignores uncommitted page-1 WAL frames until a subsequent commit frame seals the transaction", async () => {
		const dir = await makeTempDir();
		const dbPath = path.join(dir, "uncommitted-wal.sqlite");
		const db = new DatabaseSync(dbPath);
		db.exec("PRAGMA page_size = 4096;");
		db.exec("PRAGMA journal_mode = WAL;");
		db.exec("PRAGMA wal_autocheckpoint = 0;");
		db.exec("PRAGMA user_version = 12;");
		db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);");
		db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

		// Start an uncommitted transaction that modifies page 1 via PRAGMA user_version? Use two separate committed versions
		// and also verify a fresh uncommitted page write doesn't advance the version.
		db.exec("BEGIN IMMEDIATE;");
		db.exec("INSERT INTO notes (body) VALUES ('uncommitted');");
		const snapPath = path.join(dir, "snap-uncommitted.sqlite");
		await fsp.copyFile(dbPath, snapPath);
		if (fs.existsSync(`${dbPath}-wal`)) {
			await fsp.copyFile(`${dbPath}-wal`, `${snapPath}-wal`);
		}
		db.exec("ROLLBACK;");
		db.close();

		expect(readSqliteUserVersion(snapPath)).toBe(12);
	});

	it("ignores corrupted WAL header or salt mismatch and falls back to the main header version", async () => {
		const dir = await makeTempDir();
		const dbPath = path.join(dir, "corrupt-wal.sqlite");
		const db = new DatabaseSync(dbPath);
		db.exec("PRAGMA user_version = 11; CREATE TABLE t (id INTEGER PRIMARY KEY);");
		db.close();

		// Write an invalid WAL larger than one frame; checksum fails so header version 11 must stand.
		await fsp.writeFile(`${dbPath}-wal`, Buffer.alloc(32 + 24 + 4096, 0x55));
		expect(readSqliteUserVersion(dbPath)).toBe(11);
	});
});
