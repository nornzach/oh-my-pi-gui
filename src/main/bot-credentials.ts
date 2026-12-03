import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RemoteExposureMode, SavedRemoteHost } from "../shared/bot-protocol";

export interface BotHostCredential {
	baseUrl: string;
	token: string;
	name?: string;
	lastPairingCode?: string | null;
	sshHost?: string | null;
	sshPort?: number | null;
	sshUser?: string | null;
	exposureMode?: RemoteExposureMode | null;
}

export interface StoredBotHostCredential {
	baseUrl: string;
	encryptedToken: string;
}

export interface StoredSavedRemoteHost {
	id: string;
	name: string;
	baseUrl: string;
	encryptedToken: string;
	lastPairingCode?: string | null;
	sshHost?: string | null;
	sshPort?: number | null;
	sshUser?: string | null;
	exposureMode?: RemoteExposureMode | null;
	lastConnectedAt: number;
}

export interface CredentialSchema {
	botHost?: StoredBotHostCredential;
	savedHosts?: StoredSavedRemoteHost[];
}

export interface BotHostCredentialStorage {
	get(key: "botHost"): StoredBotHostCredential | undefined;
	get(key: "savedHosts"): StoredSavedRemoteHost[] | undefined;
	set(key: "botHost", value: StoredBotHostCredential): void;
	set(key: "savedHosts", value: StoredSavedRemoteHost[]): void;
	delete(key: "botHost"): void;
	delete(key: "savedHosts"): void;
}

function defaultHostName(baseUrl: string, sshHost?: string | null): string {
	if (sshHost?.trim()) return sshHost.trim();
	try {
		return new URL(baseUrl).hostname || baseUrl;
	} catch {
		return baseUrl;
	}
}

function toPublicSavedHost(entry: StoredSavedRemoteHost, needsRepair = false): SavedRemoteHost {
	return {
		id: entry.id,
		name: entry.name,
		baseUrl: entry.baseUrl,
		lastPairingCode: entry.lastPairingCode ?? null,
		sshHost: entry.sshHost ?? null,
		sshPort: entry.sshPort ?? null,
		sshUser: entry.sshUser ?? null,
		exposureMode: entry.exposureMode ?? null,
		lastConnectedAt: entry.lastConnectedAt,
		...(needsRepair ? { needsRepair: true } : {}),
	};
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

	#canEncrypt(): boolean {
		if (!this.#encryption.isEncryptionAvailable()) return false;
		if (this.#platform === "linux" && this.#encryption.getSelectedStorageBackend?.() === "basic_text") return false;
		return true;
	}

	#canDecryptToken(encryptedToken: string): boolean {
		if (!this.#canEncrypt()) return false;
		try {
			const token = this.#encryption.decryptString(Buffer.from(encryptedToken, "base64"));
			return Boolean(token);
		} catch {
			return false;
		}
	}

	#readSavedRaw(): StoredSavedRemoteHost[] {
		const raw = this.#store.get("savedHosts");
		if (Array.isArray(raw)) {
			return raw.filter(
				item =>
					item &&
					typeof item.id === "string" &&
					typeof item.baseUrl === "string" &&
					typeof item.encryptedToken === "string",
			);
		}
		return [];
	}

	read(): BotHostCredential | null {
		const stored = this.#store.get("botHost");
		if (!stored || typeof stored.baseUrl !== "string" || typeof stored.encryptedToken !== "string") return null;
		if (!this.#canEncrypt()) return null;
		try {
			const token = this.#encryption.decryptString(Buffer.from(stored.encryptedToken, "base64"));
			if (!token) return null;
			return { baseUrl: stored.baseUrl.replace(/\/+$/, ""), token };
		} catch {
			return null;
		}
	}

	write(credential: BotHostCredential): void {
		if (!this.#canEncrypt()) throw new Error("Secure credential storage is unavailable.");
		const normalizedUrl = credential.baseUrl.replace(/\/+$/, "");
		const encryptedToken = this.#encryption.encryptString(credential.token).toString("base64");
		this.#store.set("botHost", { baseUrl: normalizedUrl, encryptedToken });

		const now = Date.now();
		const existing = this.#readSavedRaw();
		const index = existing.findIndex(item => item.baseUrl.replace(/\/+$/, "") === normalizedUrl);
		const prev = index >= 0 ? existing[index] : undefined;
		const nextEntry: StoredSavedRemoteHost = {
			id: prev?.id ?? randomUUID(),
			name: credential.name?.trim() || prev?.name || defaultHostName(normalizedUrl, credential.sshHost),
			baseUrl: normalizedUrl,
			encryptedToken,
			lastPairingCode:
				credential.lastPairingCode !== undefined ? credential.lastPairingCode : (prev?.lastPairingCode ?? null),
			sshHost: credential.sshHost !== undefined ? credential.sshHost : (prev?.sshHost ?? null),
			sshPort: credential.sshPort !== undefined ? credential.sshPort : (prev?.sshPort ?? null),
			sshUser: credential.sshUser !== undefined ? credential.sshUser : (prev?.sshUser ?? null),
			exposureMode: credential.exposureMode !== undefined ? credential.exposureMode : (prev?.exposureMode ?? null),
			lastConnectedAt: now,
		};
		const nextList = existing.filter((_, idx) => idx !== index);
		nextList.unshift(nextEntry);
		this.#store.set("savedHosts", nextList.slice(0, 30));
	}

	listSavedHosts(): SavedRemoteHost[] {
		const saved = this.#readSavedRaw();
		if (saved.length === 0) {
			const legacy = this.#store.get("botHost");
			if (legacy && typeof legacy.baseUrl === "string" && typeof legacy.encryptedToken === "string") {
				const normalizedUrl = legacy.baseUrl.replace(/\/+$/, "");
				const migrated: StoredSavedRemoteHost = {
					id: randomUUID(),
					name: defaultHostName(normalizedUrl),
					baseUrl: normalizedUrl,
					encryptedToken: legacy.encryptedToken,
					lastConnectedAt: Date.now(),
				};
				this.#store.set("savedHosts", [migrated]);
				return [toPublicSavedHost(migrated, !this.#canDecryptToken(migrated.encryptedToken))];
			}
		}
		return [...saved]
			.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
			.map(entry => toPublicSavedHost(entry, !this.#canDecryptToken(entry.encryptedToken)));
	}

	selectSavedHost(id: string): (BotHostCredential & { host: SavedRemoteHost }) | null {
		if (!this.#canEncrypt()) return null;
		const saved = this.#readSavedRaw();
		const target = saved.find(item => item.id === id);
		if (!target) return null;
		try {
			const token = this.#encryption.decryptString(Buffer.from(target.encryptedToken, "base64"));
			if (!token) return null;
			const now = Date.now();
			const updatedTarget: StoredSavedRemoteHost = { ...target, lastConnectedAt: now };
			const nextList = [updatedTarget, ...saved.filter(item => item.id !== id)];
			this.#store.set("savedHosts", nextList);
			this.#store.set("botHost", { baseUrl: updatedTarget.baseUrl, encryptedToken: updatedTarget.encryptedToken });
			return {
				baseUrl: updatedTarget.baseUrl,
				token,
				lastPairingCode: updatedTarget.lastPairingCode ?? null,
				host: toPublicSavedHost(updatedTarget),
			};
		} catch {
			return null;
		}
	}

	removeSavedHost(id: string): SavedRemoteHost[] {
		const saved = this.#readSavedRaw();
		const target = saved.find(item => item.id === id);
		const next = saved.filter(item => item.id !== id);
		this.#store.set("savedHosts", next);
		const active = this.#store.get("botHost");
		if (target && active && active.baseUrl.replace(/\/+$/, "") === target.baseUrl.replace(/\/+$/, "")) {
			this.#store.delete("botHost");
		}
		return [...next]
			.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
			.map(entry => toPublicSavedHost(entry, !this.#canDecryptToken(entry.encryptedToken)));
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
