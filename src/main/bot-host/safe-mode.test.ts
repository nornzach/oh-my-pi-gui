import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BotHostSafeModeServer } from "./safe-mode";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

describe("BotHostSafeModeServer", () => {
	test("percent-encodes # and ? in immutable=1 SQLite URI fallback so auth succeeds in read-only directories (P2-19b)", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-safemode-"));
		const specialDir = path.join(root, "host#data?v=1");
		const dbPath = path.join(specialDir, "bot#host?main.db");
		cleanups.push(async () => {
			await fs.chmod(specialDir, 0o700).catch(() => undefined);
			await fs.chmod(dbPath, 0o600).catch(() => undefined);
			await fs.rm(root, { recursive: true, force: true });
		});

		await fs.mkdir(specialDir, { recursive: true });
		const validToken = "safe-mode-valid-token-1234567890";
		const tokenHash = createHash("sha256").update(validToken).digest("hex");

		// Create a WAL-mode database, populate api_tokens, checkpoint and close cleanly so no -wal/-shm remains.
		const db = new Database(dbPath);
		try {
			db.exec("PRAGMA journal_mode = WAL;");
			db.exec(`
				CREATE TABLE api_tokens (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					token_hash TEXT NOT NULL,
					revoked_at INTEGER
				);
			`);
			db.query("INSERT INTO api_tokens (id, name, token_hash, revoked_at) VALUES (?, ?, ?, NULL)").run(
				"tok-1",
				"Desktop",
				tokenHash,
			);
			db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
		} finally {
			db.close();
		}
		await fs.rm(`${dbPath}-wal`, { force: true }).catch(() => undefined);
		await fs.rm(`${dbPath}-shm`, { force: true }).catch(() => undefined);

		// Make DB and parent directory read-only so normal readonly WAL open fails with SQLITE_CANTOPEN/SQLITE_READONLY
		// (unable to create -shm) and exercises the `file:${encodedPath}?mode=ro&immutable=1` fallback.
		await fs.chmod(dbPath, 0o444);
		await fs.chmod(specialDir, 0o555);

		const upgradedBy: string[] = [];
		const safeServer = new BotHostSafeModeServer({
			safeModeReason: "db_schema_newer",
			dbPath,
			dbSchemaVersion: 99,
			onUpgrade: actorTokenId => {
				upgradedBy.push(actorTokenId);
				return { ok: true, status: "restarting", message: "Upgrading..." };
			},
		});
		const server = safeServer.start(0, "127.0.0.1");
		cleanups.push(() => safeServer.stop());
		const baseUrl = `http://127.0.0.1:${server.port}`;

		const unauthRes = await fetch(`${baseUrl}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: "Bearer wrong-token" },
		});
		expect(unauthRes.status).toBe(401);

		const okRes = await fetch(`${baseUrl}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: `Bearer ${validToken}` },
		});
		expect(okRes.status).toBe(200);
		expect(upgradedBy).toEqual(["tok-1"]);
	});
});
