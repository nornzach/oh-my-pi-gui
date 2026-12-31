import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

const AUTH_WATCHED_FILENAMES = new Set(["agent.db", "agent.db-wal", "agent.db-shm"]);

/** True when an fs.watch event inside `agentDir` may represent a change to `agent.db`. */
export function isWatchedAuthDbFilename(filename: string | null | undefined): boolean {
	if (!filename) return true;
	return AUTH_WATCHED_FILENAMES.has(path.basename(filename));
}

/**
 * Compute a deterministic digest of `auth_credentials` rows in `<agentDir>/agent.db`.
 *
 * Returns:
 * - `string`: hex SHA-256 digest of current `auth_credentials` rows (including empty table)
 * - `null`: `agent.db` or `auth_credentials` table does not exist yet
 * - `undefined`: transient SQLite lock/read error — caller must keep the previous digest
 *   instead of treating a busy read as credential deletion
 */
export function readAuthCredentialsDigest(agentDir: string): string | null | undefined {
	const dbPath = path.join(agentDir, "agent.db");
	if (!existsSync(dbPath)) return null;
	let db: DatabaseSync | null = null;
	try {
		db = new DatabaseSync(dbPath, { readOnly: true });
		db.exec("PRAGMA busy_timeout = 1000;");
		const table = db
			.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'auth_credentials'")
			.get() as { present?: number } | undefined;
		if (!table?.present) return null;

		const colRows = db.prepare("PRAGMA table_info(auth_credentials)").all() as Array<{ name?: string }>;
		const available = new Set(
			colRows.map(row => row.name).filter((name): name is string => typeof name === "string"),
		);
		const candidateCols = [
			"id",
			"provider",
			"credential_type",
			"identity_key",
			"salt",
			"disabled_cause",
			"updated_at",
			"data",
		].filter(col => available.has(col));
		if (candidateCols.length === 0) return null;

		const selectList = candidateCols.map(col => `"${col}"`).join(", ");
		const orderBy = available.has("id") ? `"id" ASC` : selectList;
		const rows = db.prepare(`SELECT ${selectList} FROM auth_credentials ORDER BY ${orderBy}`).all();
		return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
	} catch {
		return undefined;
	} finally {
		try {
			db?.close();
		} catch {
			// ignore close error on read-only probe
		}
	}
}
