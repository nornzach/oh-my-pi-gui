import * as fs from "node:fs";
import * as path from "node:path";

export interface VersionedEnvelope<T> {
	schemaVersion: number;
	updatedAt: number;
	data: T;
}

export interface VersionedJsonStoreOptions<T> {
	filePath: string;
	currentVersion: number;
	defaultValue: () => T;
	migrate?: (raw: unknown, fromVersion: number) => T;
	mode?: number;
}

export interface VersionedReadResult<T> {
	value: T;
	source: "primary" | "sidecar" | "last-good" | "default";
	/** True when the primary file belongs to a newer app schema and was preserved untouched. */
	newerSchemaDetected: boolean;
	primarySchemaVersion: number | null;
	activeWritePath: string;
}

function sidecarPathFor(filePath: string, version: number): string {
	const ext = path.extname(filePath);
	const stem = ext ? filePath.slice(0, -ext.length) : filePath;
	return `${stem}.v${version}${ext || ".json"}`;
}

function lastGoodPathFor(filePath: string): string {
	return `${filePath}.last-good`;
}

function atomicWriteJsonSync(targetPath: string, content: string, mode = 0o600): void {
	const dir = path.dirname(targetPath);
	fs.mkdirSync(dir, { recursive: true });
	const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	let fd: number | null = null;
	try {
		fd = fs.openSync(tmpPath, "w", mode);
		fs.writeSync(fd, content, 0, "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = null;
		fs.renameSync(tmpPath, targetPath);
	} catch (err) {
		if (fd !== null) {
			try {
				fs.closeSync(fd);
			} catch {
				// ignore
			}
		}
		try {
			fs.unlinkSync(tmpPath);
		} catch {
			// ignore
		}
		throw err;
	}
}

function parseEnvelope<T>(rawText: string): { version: number; payload: unknown; isEnvelope: boolean } {
	const parsed = JSON.parse(rawText) as unknown;
	if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
		const rec = parsed as Record<string, unknown>;
		if (typeof rec.schemaVersion === "number" && Number.isFinite(rec.schemaVersion) && "data" in rec) {
			return { version: Math.floor(rec.schemaVersion), payload: rec.data, isEnvelope: true };
		}
	}
	// Legacy unversioned JSON file -> treat as schemaVersion 0
	return { version: 0, payload: parsed as T, isEnvelope: false };
}

/**
 * Downgrade-safe, atomic versioned JSON store (M9):
 * - Every saved file carries `{ schemaVersion, updatedAt, data }`.
 * - If an older app build reads a file with `schemaVersion > currentVersion`:
 *   NEVER overwrites or renames the primary file to `.corrupt`; instead reads/writes
 *   a parallel sidecar `<file>.v<currentVersion>.json` while preserving the newer original!
 * - Maintains an atomic `.last-good` backup (`tmp -> fsync -> rename`) so sudden power loss
 *   or partial writes automatically recover cleanly.
 */
export class VersionedJsonStore<T> {
	readonly #filePath: string;
	readonly #currentVersion: number;
	readonly #defaultValue: () => T;
	readonly #migrate?: (raw: unknown, fromVersion: number) => T;
	readonly #mode: number;
	#bypassToSidecar = false;

	constructor(options: VersionedJsonStoreOptions<T>) {
		this.#filePath = options.filePath;
		this.#currentVersion = options.currentVersion;
		this.#defaultValue = options.defaultValue;
		this.#migrate = options.migrate;
		this.#mode = options.mode ?? 0o600;
	}

	get primaryPath(): string {
		return this.#filePath;
	}

	get sidecarPath(): string {
		return sidecarPathFor(this.#filePath, this.#currentVersion);
	}

	get lastGoodPath(): string {
		return lastGoodPathFor(this.#filePath);
	}

	read(): VersionedReadResult<T> {
		this.#bypassToSidecar = false;
		const primary = this.#tryReadFile(this.#filePath);
		if (primary.kind === "ok") {
			if (primary.version > this.#currentVersion) {
				// Newer version detected! Preserve primary untouched & switch active I/O to versioned sidecar.
				this.#bypassToSidecar = true;
				const sidecar = this.#tryReadFile(this.sidecarPath);
				if (sidecar.kind === "ok" && sidecar.version <= this.#currentVersion) {
					return {
						value: this.#decode(sidecar.payload, sidecar.version),
						source: "sidecar",
						newerSchemaDetected: true,
						primarySchemaVersion: primary.version,
						activeWritePath: this.sidecarPath,
					};
				}
				return {
					value: this.#defaultValue(),
					source: "default",
					newerSchemaDetected: true,
					primarySchemaVersion: primary.version,
					activeWritePath: this.sidecarPath,
				};
			}
			return {
				value: this.#decode(primary.payload, primary.version),
				source: "primary",
				newerSchemaDetected: false,
				primarySchemaVersion: primary.version,
				activeWritePath: this.#filePath,
			};
		}

		// Primary missing or unreadable -> inspect `.last-good` without ever destroying primary
		const backup = this.#tryReadFile(this.lastGoodPath);
		if (backup.kind === "ok" && backup.version > this.#currentVersion) {
			// Backup belongs to a newer schema: preserve BOTH primary and `.last-good` untouched!
			this.#bypassToSidecar = true;
			const sidecar = this.#tryReadFile(this.sidecarPath);
			if (sidecar.kind === "ok" && sidecar.version <= this.#currentVersion) {
				return {
					value: this.#decode(sidecar.payload, sidecar.version),
					source: "sidecar",
					newerSchemaDetected: true,
					primarySchemaVersion: backup.version,
					activeWritePath: this.sidecarPath,
				};
			}
			return {
				value: this.#defaultValue(),
				source: "default",
				newerSchemaDetected: true,
				primarySchemaVersion: backup.version,
				activeWritePath: this.sidecarPath,
			};
		}

		if (backup.kind === "ok" && backup.version <= this.#currentVersion) {
			return {
				value: this.#decode(backup.payload, backup.version),
				source: "last-good",
				newerSchemaDetected: false,
				primarySchemaVersion: backup.version,
				activeWritePath: this.#filePath,
			};
		}

		if (primary.kind === "invalid") {
			// Primary exists on disk as corrupt/unrecognized format with no compatible `.last-good`:
			// route writes to sidecar so we NEVER silently destroy the unreadable primary file!
			this.#bypassToSidecar = true;
			const sidecar = this.#tryReadFile(this.sidecarPath);
			if (sidecar.kind === "ok" && sidecar.version <= this.#currentVersion) {
				return {
					value: this.#decode(sidecar.payload, sidecar.version),
					source: "sidecar",
					newerSchemaDetected: false,
					primarySchemaVersion: null,
					activeWritePath: this.sidecarPath,
				};
			}
			return {
				value: this.#defaultValue(),
				source: "default",
				newerSchemaDetected: false,
				primarySchemaVersion: null,
				activeWritePath: this.sidecarPath,
			};
		}

		return {
			value: this.#defaultValue(),
			source: "default",
			newerSchemaDetected: false,
			primarySchemaVersion: null,
			activeWritePath: this.#filePath,
		};
	}

	write(data: T): { writtenPath: string; bypassedPrimary: boolean } {
		// Re-check primary & `.last-good` before writing so we never clobber a newer or corrupt primary
		if (!this.#bypassToSidecar) {
			const probe = this.#tryReadFile(this.#filePath);
			const backupProbe = this.#tryReadFile(this.lastGoodPath);
			if (
				(probe.kind === "ok" && probe.version > this.#currentVersion) ||
				(backupProbe.kind === "ok" && backupProbe.version > this.#currentVersion)
			) {
				this.#bypassToSidecar = true;
			} else if (probe.kind === "invalid") {
				if (backupProbe.kind === "ok" && backupProbe.version <= this.#currentVersion) {
					// Recovering cleanly from a compatible `.last-good`: preserve the corrupt primary copy first
					try {
						fs.copyFileSync(this.#filePath, `${this.#filePath}.corrupt-${Date.now()}`);
					} catch {
						// best effort
					}
				} else {
					this.#bypassToSidecar = true;
				}
			}
		}
		const targetPath = this.#bypassToSidecar ? this.sidecarPath : this.#filePath;
		const envelope: VersionedEnvelope<T> = {
			schemaVersion: this.#currentVersion,
			updatedAt: Date.now(),
			data,
		};
		const serialized = `${JSON.stringify(envelope, null, 2)}\n`;
		atomicWriteJsonSync(targetPath, serialized, this.#mode);
		// Keep `.last-good` synced for whichever path we own (never overwrite primary's backup if bypassed)
		const backupPath = lastGoodPathFor(targetPath);
		atomicWriteJsonSync(backupPath, serialized, this.#mode);
		return { writtenPath: targetPath, bypassedPrimary: this.#bypassToSidecar };
	}

	#decode(payload: unknown, version: number): T {
		if (version === this.#currentVersion) return payload as T;
		if (this.#migrate) return this.#migrate(payload, version);
		return payload as T;
	}

	#tryReadFile(
		filePath: string,
	): { kind: "ok"; version: number; payload: unknown } | { kind: "missing" } | { kind: "invalid" } {
		try {
			const raw = fs.readFileSync(filePath, "utf8");
			const parsed = parseEnvelope<T>(raw);
			return { kind: "ok", version: parsed.version, payload: parsed.payload };
		} catch (err) {
			if (err && typeof err === "object" && (err as { code?: string }).code === "ENOENT") {
				return { kind: "missing" };
			}
			return { kind: "invalid" };
		}
	}
}
