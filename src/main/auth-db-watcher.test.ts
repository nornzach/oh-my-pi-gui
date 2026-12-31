import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { isWatchedAuthDbFilename, readAuthCredentialsDigest } from "./auth-db-watcher";

const tmpDirs: string[] = [];

async function makeTempAgentDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-watcher-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("auth-db-watcher", () => {
	it("matches agent.db and its WAL/SHM sidecar files", () => {
		expect(isWatchedAuthDbFilename("agent.db")).toBe(true);
		expect(isWatchedAuthDbFilename("agent.db-wal")).toBe(true);
		expect(isWatchedAuthDbFilename("agent.db-shm")).toBe(true);
		expect(isWatchedAuthDbFilename("")).toBe(true);
		expect(isWatchedAuthDbFilename(null)).toBe(true);
		expect(isWatchedAuthDbFilename("models.yml")).toBe(false);
		expect(isWatchedAuthDbFilename("sessions.jsonl")).toBe(false);
	});

	it("returns null when agent.db does not exist", async () => {
		const dir = await makeTempAgentDir();
		expect(readAuthCredentialsDigest(dir)).toBeNull();
	});

	it("changes digest when auth_credentials changes, but ignores unrelated table writes", async () => {
		const dir = await makeTempAgentDir();
		const dbPath = path.join(dir, "agent.db");
		const db = new DatabaseSync(dbPath);
		try {
			db.exec(`
				CREATE TABLE auth_credentials (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					provider TEXT NOT NULL,
					credential_type TEXT NOT NULL,
					identity_key TEXT,
					disabled_cause TEXT,
					updated_at INTEGER,
					data TEXT NOT NULL
				);
				CREATE TABLE model_cache (
					provider TEXT PRIMARY KEY,
					payload TEXT NOT NULL
				);
			`);
			const emptyDigest = readAuthCredentialsDigest(dir);
			expect(typeof emptyDigest).toBe("string");

			// Unrelated cache write must NOT change the auth digest.
			db.prepare("INSERT INTO model_cache(provider, payload) VALUES (?, ?)").run("openai", "{}");
			expect(readAuthCredentialsDigest(dir)).toBe(emptyDigest);

			// External `omp login antigravity-cli` writes a row to auth_credentials.
			db.prepare(
				"INSERT INTO auth_credentials(provider, credential_type, identity_key, updated_at, data) VALUES (?, ?, ?, ?, ?)",
			).run("antigravity-cli", "oauth", "user@example.com", 1000, '{"access":"tok-1"}');
			const afterLogin = readAuthCredentialsDigest(dir);
			expect(typeof afterLogin).toBe("string");
			expect(afterLogin).not.toBe(emptyDigest);

			// Another unrelated write still preserves the post-login digest.
			db.prepare("UPDATE model_cache SET payload = ? WHERE provider = ?").run('{"v":2}', "openai");
			expect(readAuthCredentialsDigest(dir)).toBe(afterLogin);

			// Disabling or deleting the credential changes the digest again.
			db.prepare("UPDATE auth_credentials SET disabled_cause = ? WHERE provider = ?").run(
				"revoked",
				"antigravity-cli",
			);
			const afterDisable = readAuthCredentialsDigest(dir);
			expect(afterDisable).not.toBe(afterLogin);
		} finally {
			db.close();
		}
	});

	it("observes uncheckpointed WAL-mode commits written by another live connection", async () => {
		const dir = await makeTempAgentDir();
		const dbPath = path.join(dir, "agent.db");
		const writer = new DatabaseSync(dbPath);
		try {
			writer.exec(`
				PRAGMA journal_mode = WAL;
				CREATE TABLE auth_credentials (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					provider TEXT NOT NULL,
					credential_type TEXT NOT NULL,
					data TEXT NOT NULL,
					salt TEXT DEFAULT NULL,
					disabled_cause TEXT DEFAULT NULL,
					identity_key TEXT DEFAULT NULL,
					updated_at INTEGER
				);
			`);
			const before = readAuthCredentialsDigest(dir);
			expect(typeof before).toBe("string");

			// Commit while writer keeps the WAL connection open (no checkpoint).
			writer
				.prepare(
					"INSERT INTO auth_credentials(provider, credential_type, data, identity_key, updated_at) VALUES (?, ?, ?, ?, ?)",
				)
				.run("antigravity-cli", "oauth", '{"access":"wal-tok"}', "wal@example.com", 2000);
			const afterWalInsert = readAuthCredentialsDigest(dir);
			expect(typeof afterWalInsert).toBe("string");
			expect(afterWalInsert).not.toBe(before);
		} finally {
			writer.close();
		}
	});
});
