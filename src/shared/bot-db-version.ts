import * as fs from "node:fs";

/**
 * Canonical SQLite schema version (`PRAGMA user_version`) shared across
 * both `local-bot/store.ts` and `bot-host/store.ts` (M9).
 *
 * Increment ONLY when introducing a schema change that older binaries cannot
 * safely read or migrate backward. Stores MUST read `PRAGMA user_version`
 * BEFORE executing any write, WAL mode toggle, or DDL statement; if the on-disk
 * version exceeds `BOT_DB_SCHEMA_VERSION`, they MUST close immediately without
 * modifying a single byte and throw `NewerDatabaseSchemaError`.
 */
export const BOT_DB_SCHEMA_VERSION = 12;

export class NewerDatabaseSchemaError extends Error {
	readonly dbSchemaVersion: number;
	readonly supportedSchemaVersion: number;
	readonly dbPath: string;

	constructor(dbSchemaVersion: number, supportedSchemaVersion: number, dbPath: string) {
		super(
			`Database schema version ${dbSchemaVersion} is newer than supported version ${supportedSchemaVersion} (${dbPath}). Upgrade the host binary instead of downgrading.`,
		);
		this.name = "NewerDatabaseSchemaError";
		this.dbSchemaVersion = dbSchemaVersion;
		this.supportedSchemaVersion = supportedSchemaVersion;
		this.dbPath = dbPath;
	}
}

const SQLITE_HEADER_MAGIC = "SQLite format 3\0";
const WAL_MAGIC_LE = 0x377f0682;
const WAL_MAGIC_BE = 0x377f0683;
const WAL_HEADER_SIZE = 32;
const WAL_FRAME_HEADER_SIZE = 24;

function readExactSync(fd: number, buf: Buffer, length: number, position: number): number {
	let total = 0;
	while (total < length) {
		const n = fs.readSync(fd, buf, total, length - total, position + total);
		if (n <= 0) break;
		total += n;
	}
	return total;
}

function walChecksum(
	buf: Buffer,
	offset: number,
	length: number,
	littleEndian: boolean,
	initS0: number,
	initS1: number,
): [number, number] {
	let s0 = initS0 >>> 0;
	let s1 = initS1 >>> 0;
	for (let i = offset; i < offset + length; i += 8) {
		const w0 = littleEndian ? buf.readUInt32LE(i) : buf.readUInt32BE(i);
		const w1 = littleEndian ? buf.readUInt32LE(i + 4) : buf.readUInt32BE(i + 4);
		s0 = (s0 + w0 + s1) >>> 0;
		s1 = (s1 + w1 + s0) >>> 0;
	}
	return [s0, s1];
}

/**
 * Pure filesystem read-only `PRAGMA user_version` inspector (M9 / W2-19):
 * Reads the SQLite database header (offset 60) directly via `fs.openSync(..., "r")`
 * AND streams committed WAL frames from `<dbPath>-wal` one fixed-size frame at a time
 * via file descriptor (`fs.readSync`, O(pageSize) peak RAM regardless of WAL size),
 * touching ZERO SQLite locks, creating ZERO `-shm`/`-wal` sidecars, and working
 * even on read-only directories or uncheckpointed crash WALs.
 *
 * Returns `null` if the file does not exist, is empty, or is not a valid SQLite file.
 */
export function readSqliteUserVersion(dbPath: string): number | null {
	if (!dbPath || dbPath === ":memory:") return null;
	let fd: number | null = null;
	let headerVersion: number;
	let pageSize: number;
	try {
		fd = fs.openSync(dbPath, "r");
		const header = Buffer.alloc(100);
		const bytesRead = readExactSync(fd, header, 100, 0);
		if (bytesRead < 100) return null;
		if (header.subarray(0, 16).toString("latin1") !== SQLITE_HEADER_MAGIC) return null;
		const rawPageSize = header.readUInt16BE(16);
		pageSize = rawPageSize === 1 ? 65536 : rawPageSize;
		if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) return null;
		headerVersion = header.readUInt32BE(60);
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore
			}
		}
	}

	// Stream companion `-wal` file read-only frame-by-frame via FD for any newer committed page 1 header
	const walPath = `${dbPath}-wal`;
	let walFd: number | null = null;
	try {
		walFd = fs.openSync(walPath, "r");
		const walSize = fs.fstatSync(walFd).size;
		const frameSize = WAL_FRAME_HEADER_SIZE + pageSize;
		if (walSize >= WAL_HEADER_SIZE + frameSize) {
			const walHeader = Buffer.allocUnsafe(WAL_HEADER_SIZE);
			if (readExactSync(walFd, walHeader, WAL_HEADER_SIZE, 0) === WAL_HEADER_SIZE) {
				const magic = walHeader.readUInt32BE(0);
				if (magic === WAL_MAGIC_LE || magic === WAL_MAGIC_BE) {
					const littleEndian = magic === WAL_MAGIC_LE;
					const walPageSize = walHeader.readUInt32BE(8);
					if (walPageSize === pageSize) {
						const salt1 = walHeader.readUInt32BE(16);
						const salt2 = walHeader.readUInt32BE(20);
						const expectedCksum1 = walHeader.readUInt32BE(24);
						const expectedCksum2 = walHeader.readUInt32BE(28);
						const [hdrCksum1, hdrCksum2] = walChecksum(walHeader, 0, 24, littleEndian, 0, 0);
						if (hdrCksum1 === expectedCksum1 && hdrCksum2 === expectedCksum2) {
							let cksum1 = hdrCksum1;
							let cksum2 = hdrCksum2;
							let pendingPage1Version: number | null = null;
							let committedPage1Version: number | null = null;
							const frameBuf = Buffer.allocUnsafe(frameSize);
							for (let pos = WAL_HEADER_SIZE; pos + frameSize <= walSize; pos += frameSize) {
								if (readExactSync(walFd, frameBuf, frameSize, pos) !== frameSize) break;
								const frameSalt1 = frameBuf.readUInt32BE(8);
								const frameSalt2 = frameBuf.readUInt32BE(12);
								if (frameSalt1 !== salt1 || frameSalt2 !== salt2) break;
								const [s1, s2] = walChecksum(frameBuf, 0, 8, littleEndian, cksum1, cksum2);
								const [f1, f2] = walChecksum(frameBuf, WAL_FRAME_HEADER_SIZE, pageSize, littleEndian, s1, s2);
								const frameCksum1 = frameBuf.readUInt32BE(16);
								const frameCksum2 = frameBuf.readUInt32BE(20);
								if (f1 !== frameCksum1 || f2 !== frameCksum2) break;
								cksum1 = f1;
								cksum2 = f2;
								const pageNumber = frameBuf.readUInt32BE(0);
								const dbSizeAfterCommit = frameBuf.readUInt32BE(4);
								if (pageNumber === 1) {
									const pageData = frameBuf.subarray(WAL_FRAME_HEADER_SIZE, WAL_FRAME_HEADER_SIZE + 100);
									if (pageData.subarray(0, 16).toString("latin1") === SQLITE_HEADER_MAGIC) {
										pendingPage1Version = pageData.readUInt32BE(60);
									}
								}
								if (dbSizeAfterCommit > 0 && pendingPage1Version !== null) {
									committedPage1Version = pendingPage1Version;
								}
							}
							if (committedPage1Version !== null) {
								return committedPage1Version;
							}
						}
					}
				}
			}
		}
	} catch {
		// No WAL or unreadable WAL: header version stands
	} finally {
		if (walFd !== null) {
			try {
				fs.closeSync(walFd);
			} catch {
				// ignore
			}
		}
	}

	return headerVersion;
}
