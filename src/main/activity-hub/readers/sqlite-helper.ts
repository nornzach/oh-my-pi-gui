import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const SQLITE_READONLY = 8;
const SQLITE_CANTOPEN = 14;

function hasWalSidecars(dbPath: string): boolean {
	return fs.existsSync(`${dbPath}-wal`) || fs.existsSync(`${dbPath}-shm`);
}

function isWalModeHeader(dbPath: string): boolean {
	let fd: number | null = null;
	try {
		fd = fs.openSync(dbPath, "r");
		const header = Buffer.alloc(2);
		const bytesRead = fs.readSync(fd, header, 0, 2, 18);
		if (bytesRead < 2) return false;
		return header[0] === 2 || header[1] === 2;
	} catch {
		return false;
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore close error
			}
		}
	}
}

function isCantOpenOrReadOnlyError(err: unknown): boolean {
	if (!err || typeof err !== "object") return false;
	const rec = err as { errcode?: unknown; errstr?: unknown; message?: unknown };
	if (typeof rec.errcode === "number" && Number.isFinite(rec.errcode)) {
		const primaryCode = rec.errcode & 0xff;
		if (primaryCode === SQLITE_CANTOPEN || primaryCode === SQLITE_READONLY) {
			return true;
		}
	}
	const combined = [
		typeof rec.errstr === "string" ? rec.errstr : "",
		typeof rec.message === "string" ? rec.message : "",
	]
		.join(" ")
		.toLowerCase();
	return (
		combined.includes("unable to open database file") ||
		combined.includes("sqlite_cantopen") ||
		combined.includes("readonly database") ||
		combined.includes("sqlite_readonly")
	);
}

function toImmutableSqliteUri(dbPath: string): string {
	return `${pathToFileURL(path.resolve(dbPath)).href}?immutable=1`;
}

function probeReadable(db: DatabaseSync): void {
	db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
}

function closeQuietly(db: DatabaseSync | null): void {
	if (!db) return;
	try {
		db.close();
	} catch {
		// ignore close error
	}
}

function openImmutableSqlite(resolvedPath: string): DatabaseSync {
	const db = new DatabaseSync(toImmutableSqliteUri(resolvedPath), { readOnly: true });
	try {
		probeReadable(db);
		return db;
	} catch (err) {
		closeQuietly(db);
		throw err;
	}
}

/**
 * Opens an existing SQLite database strictly for read-only inspection.
 *
 * Cleanly closed WAL-mode databases leave header bytes 18-19 at `[2, 2]` after
 * removing `-wal`/`-shm`. Opening such a file with `{ readOnly: true }` can
 * fail with `SQLITE_CANTOPEN` (Electron 36 / Node 22.19) or
 * `SQLITE_READONLY_DIRECTORY` (on read-only directories), or create stray
 * `-wal`/`-shm` sidecars in writable directories. When neither WAL sidecar
 * exists, opening via a `file:...?immutable=1` URI reads the checkpointed main
 * database safely without touching the filesystem.
 */
export function openReadOnlySqlite(dbPath: string, timeoutMs = 2000): DatabaseSync {
	const resolvedPath = path.resolve(dbPath);

	// Fast path: cleanly closed WAL DB with no active -wal/-shm sidecars.
	// Using immutable=1 avoids both SQLITE_CANTOPEN on Node 22.19/Electron 36
	// and stray sidecar creation on Node 24+/26+.
	if (isWalModeHeader(resolvedPath) && !hasWalSidecars(resolvedPath)) {
		try {
			return openImmutableSqlite(resolvedPath);
		} catch {
			// Fall through to standard read-only open if URI mode fails for any reason.
		}
	}

	let db: DatabaseSync | null = null;
	try {
		db = new DatabaseSync(resolvedPath, { readOnly: true, timeout: timeoutMs });
		probeReadable(db);
		return db;
	} catch (err) {
		closeQuietly(db);
		if (isCantOpenOrReadOnlyError(err) && fs.existsSync(resolvedPath) && !hasWalSidecars(resolvedPath)) {
			return openImmutableSqlite(resolvedPath);
		}
		throw err;
	}
}

export function getTableColumns(db: DatabaseSync, table: string): Set<string> {
	const escaped = table.replaceAll('"', '""');
	const rows = db.prepare(`PRAGMA table_info("${escaped}")`).all() as Array<{ name?: unknown }>;
	const cols = new Set<string>();
	for (const row of rows) {
		if (typeof row.name === "string" && row.name.length > 0) {
			cols.add(row.name);
		}
	}
	return cols;
}
