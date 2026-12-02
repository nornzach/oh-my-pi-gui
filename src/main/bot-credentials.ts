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
