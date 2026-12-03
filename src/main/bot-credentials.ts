import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export interface BotHostCredential {
	baseUrl: string;
	token: string;
}

export interface StoredBotHostCredential {
	baseUrl: string;
	encryptedToken: string;
}

export interface CredentialSchema {
	botHost?: StoredBotHostCredential;
}

export interface BotHostCredentialStorage {
	get(key: "botHost"): StoredBotHostCredential | undefined;
	set(key: "botHost", value: StoredBotHostCredential): void;
	delete(key: "botHost"): void;
}

export interface BotHostEncryption {
	isEncryptionAvailable(): boolean;
	encryptString(value: string): Buffer;
	decryptString(value: Buffer): string;
	getSelectedStorageBackend?(): string;
}

export class BotHostCredentialStore {
	readonly #store: BotHostCredentialStorage;
	readonly #encryption: BotHostEncryption;
	readonly #platform: NodeJS.Platform;

	constructor(
		store: BotHostCredentialStorage,
		encryption: BotHostEncryption,
		platform: NodeJS.Platform = process.platform,
	) {
		this.#store = store;
		this.#encryption = encryption;
		this.#platform = platform;
	}

	read(): BotHostCredential | null {
		const stored = this.#store.get("botHost");
		if (!stored || typeof stored.baseUrl !== "string" || typeof stored.encryptedToken !== "string") return null;
		if (!this.#encryption.isEncryptionAvailable()) return null;
		if (this.#platform === "linux" && this.#encryption.getSelectedStorageBackend?.() === "basic_text") return null;
		try {
			const token = this.#encryption.decryptString(Buffer.from(stored.encryptedToken, "base64"));
			if (!token) return null;
			return { baseUrl: stored.baseUrl.replace(/\/+$/, ""), token };
		} catch {
			return null;
		}
	}

	write(credential: BotHostCredential): void {
		if (!this.#encryption.isEncryptionAvailable()) throw new Error("Secure credential storage is unavailable.");
		if (this.#platform === "linux" && this.#encryption.getSelectedStorageBackend?.() === "basic_text") {
			throw new Error("Secure credential storage is unavailable.");
		}
		const encryptedToken = this.#encryption.encryptString(credential.token).toString("base64");
		this.#store.set("botHost", { baseUrl: credential.baseUrl.replace(/\/+$/, ""), encryptedToken });
	}

	clear(): void {
		this.#store.delete("botHost");
	}
}

const FILE_ENC_VERSION = 1;
const FILE_ENC_IV_BYTES = 12;
const FILE_ENC_TAG_BYTES = 16;
const FILE_ENC_KEY_BYTES = 32;

/**
 * File-backed AES-256-GCM encryption using an owner-only (0600) random key file.
 * Used on macOS so ad-hoc signed builds never trigger repeated Keychain password prompts
 * for "omp Safe Storage" across launches or rebuilds.
 */
export function createFileBackedEncryption(keyFilePath: string): BotHostEncryption {
	let cachedKey: Buffer | null = null;

	const loadOrCreateKey = (): Buffer => {
		if (cachedKey) return cachedKey;
		try {
			const raw = fs.readFileSync(keyFilePath);
			if (raw.length === FILE_ENC_KEY_BYTES) {
				cachedKey = raw;
				return raw;
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		const dir = path.dirname(keyFilePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const fresh = randomBytes(FILE_ENC_KEY_BYTES);
		fs.writeFileSync(keyFilePath, fresh, { mode: 0o600 });
		try {
			fs.chmodSync(keyFilePath, 0o600);
		} catch {
			// best-effort on non-POSIX filesystems
		}
		cachedKey = fresh;
		return fresh;
	};

	return {
		isEncryptionAvailable: () => true,
		encryptString(value: string): Buffer {
			const key = loadOrCreateKey();
			const iv = randomBytes(FILE_ENC_IV_BYTES);
			const cipher = createCipheriv("aes-256-gcm", key, iv);
			const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
			const tag = cipher.getAuthTag();
			return Buffer.concat([Buffer.from([FILE_ENC_VERSION]), iv, tag, ciphertext]);
		},
		decryptString(payload: Buffer): string {
			const headerLen = 1 + FILE_ENC_IV_BYTES + FILE_ENC_TAG_BYTES;
			if (payload.length <= headerLen || payload[0] !== FILE_ENC_VERSION) {
				throw new Error("Unsupported encrypted credential format.");
			}
			const key = loadOrCreateKey();
			const iv = payload.subarray(1, 1 + FILE_ENC_IV_BYTES);
			const tag = payload.subarray(1 + FILE_ENC_IV_BYTES, headerLen);
			const ciphertext = payload.subarray(headerLen);
			const decipher = createDecipheriv("aes-256-gcm", key, iv);
			decipher.setAuthTag(tag);
			return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
		},
	};
}
