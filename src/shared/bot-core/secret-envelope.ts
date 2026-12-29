import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const GCM_PREFIX = "enc:gcm:v1:";
const SAFE_STORAGE_PREFIX = "enc:ss:v1:";
const KEY_BYTES = 32;
const IV_BYTES = 12;

export interface SafeStorageLike {
	isEncryptionAvailable(): boolean;
	encryptString(plaintext: string): Buffer;
	decryptString(encrypted: Buffer): string;
}

export type SecretDecryptResult = { ok: true; value: string } | { ok: false; unreadable: true };

/**
 * Lightweight synchronous at-rest encryption envelope for sensitive SQLite `settings` values
 * (channel secrets, companion bearer tokens).
 *
 * - Prefers Electron `safeStorage` when provided & available (`enc:ss:v1:...`).
 * - Falls back to AES-256-GCM using a `0o600` local key file next to the SQLite database
 *   (`enc:gcm:v1:<iv>:<tag>:<ciphertext>`), or an ephemeral in-memory key for `:memory:` DBs.
 * - Transparently reads legacy plaintext values so upgrades never lose existing configs.
 */
export class LocalSecretEnvelope {
	readonly #keyFilePath: string | null;
	readonly #safeStorage?: SafeStorageLike;
	#key: Buffer | null = null;

	constructor(dbPath: string, options?: { keyFileName?: string; safeStorage?: SafeStorageLike }) {
		const trimmed = dbPath.trim();
		const isInMemory = !trimmed || trimmed === ":memory:" || trimmed.startsWith("file::memory:");
		this.#keyFilePath = isInMemory
			? null
			: path.join(path.dirname(path.resolve(trimmed)), options?.keyFileName ?? ".omp-store.key");
		this.#safeStorage = options?.safeStorage;
	}

	isEncrypted(stored: string): boolean {
		return stored.startsWith(GCM_PREFIX) || stored.startsWith(SAFE_STORAGE_PREFIX);
	}

	#parseKeyBuffer(raw: Buffer): Buffer | null {
		if (raw.length === KEY_BYTES) {
			return raw;
		}
		const trimmed = raw.toString("utf8").trim();
		if (!trimmed || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return null;
		const decoded = Buffer.from(trimmed, "base64");
		if (decoded.length === KEY_BYTES) {
			return decoded;
		}
		return null;
	}

	/** Read existing key without creating or overwriting any file on disk. */
	#readKey(): Buffer | null {
		if (this.#key) return this.#key;
		if (!this.#keyFilePath) return null;
		try {
			const existing = fs.readFileSync(this.#keyFilePath);
			const parsed = this.#parseKeyBuffer(existing);
			if (!parsed) return null;
			this.#key = parsed;
			return this.#key;
		} catch {
			return null;
		}
	}

	#getOrCreateKey(): Buffer {
		if (this.#key) return this.#key;
		if (!this.#keyFilePath) {
			this.#key = randomBytes(KEY_BYTES);
			return this.#key;
		}
		try {
			const existing = fs.readFileSync(this.#keyFilePath);
			const parsed = this.#parseKeyBuffer(existing);
			if (parsed) {
				this.#key = parsed;
				return this.#key;
			}
			throw new Error(`Corrupt secret envelope key file at ${this.#keyFilePath} (${existing.length} bytes).`);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				throw err;
			}
		}

		const dir = path.dirname(this.#keyFilePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const generated = randomBytes(KEY_BYTES);
		const encoded = `${generated.toString("base64")}\n`;
		const tmpPath = path.join(
			dir,
			`.${path.basename(this.#keyFilePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
		);
		let createdTmp = false;
		const readExistingAfterRace = (): Buffer => {
			const raceExisting = fs.readFileSync(this.#keyFilePath!);
			const parsed = this.#parseKeyBuffer(raceExisting);
			if (parsed) {
				this.#key = parsed;
				return this.#key;
			}
			throw new Error(
				`Existing secret envelope key file at ${this.#keyFilePath} is unreadable or corrupt (${raceExisting.length} bytes).`,
			);
		};
		try {
			fs.writeFileSync(tmpPath, encoded, { flag: "wx", mode: 0o600 });
			createdTmp = true;
			try {
				fs.chmodSync(tmpPath, 0o600);
			} catch {
				// ignore chmod on Windows / non-POSIX filesystems
			}
			try {
				fs.linkSync(tmpPath, this.#keyFilePath);
				this.#key = generated;
				return this.#key;
			} catch (linkErr) {
				const code = (linkErr as NodeJS.ErrnoException).code;
				if (code === "EEXIST") {
					return readExistingAfterRace();
				}
				if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV") {
					try {
						fs.writeFileSync(this.#keyFilePath, encoded, { flag: "wx", mode: 0o600 });
						try {
							fs.chmodSync(this.#keyFilePath, 0o600);
						} catch {
							// ignore chmod on Windows
						}
						this.#key = generated;
						return this.#key;
					} catch (wxErr) {
						if ((wxErr as NodeJS.ErrnoException).code === "EEXIST") {
							return readExistingAfterRace();
						}
						throw wxErr;
					}
				}
				throw linkErr;
			}
		} finally {
			if (createdTmp) {
				try {
					fs.unlinkSync(tmpPath);
				} catch {
					// ignore cleanup error
				}
			}
		}
	}

	encrypt(plaintext: string): string {
		if (this.#safeStorage) {
			try {
				if (this.#safeStorage.isEncryptionAvailable()) {
					const buf = this.#safeStorage.encryptString(plaintext);
					return `${SAFE_STORAGE_PREFIX}${buf.toString("base64")}`;
				}
			} catch {
				// Fall back to local AES-256-GCM key file.
			}
		}
		const key = this.#getOrCreateKey();
		const iv = randomBytes(IV_BYTES);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
		const tag = cipher.getAuthTag();
		return `${GCM_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
	}

	decrypt(stored: string): string | null {
		if (stored.startsWith(SAFE_STORAGE_PREFIX)) {
			if (!this.#safeStorage) return null;
			try {
				if (!this.#safeStorage.isEncryptionAvailable()) return null;
				const buf = Buffer.from(stored.slice(SAFE_STORAGE_PREFIX.length), "base64");
				return this.#safeStorage.decryptString(buf);
			} catch {
				return null;
			}
		}
		if (stored.startsWith(GCM_PREFIX)) {
			const parts = stored.slice(GCM_PREFIX.length).split(":");
			if (parts.length !== 3) return null;
			try {
				const iv = Buffer.from(parts[0]!, "base64");
				const tag = Buffer.from(parts[1]!, "base64");
				const ct = Buffer.from(parts[2]!, "base64");
				if (iv.length !== IV_BYTES || tag.length !== 16) return null;
				const key = this.#readKey();
				if (!key) return null;
				const decipher = createDecipheriv("aes-256-gcm", key, iv);
				decipher.setAuthTag(tag);
				return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
			} catch {
				return null;
			}
		}
		// Legacy plaintext JSON value — return as-is for transparent migration.
		return stored;
	}

	tryDecrypt(stored: string): SecretDecryptResult {
		const value = this.decrypt(stored);
		if (value !== null) {
			return { ok: true, value };
		}
		return { ok: false, unreadable: true };
	}

	hasUnreadableCiphertext(stored: string): boolean {
		if (!this.isEncrypted(stored)) return false;
		return this.decrypt(stored) === null;
	}
}
