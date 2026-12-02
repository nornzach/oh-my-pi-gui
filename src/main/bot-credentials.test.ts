import { describe, expect, it, vi } from "vitest";
import {
	type BotHostCredentialStorage,
	BotHostCredentialStore,
	type BotHostEncryption,
	type StoredBotHostCredential,
} from "./bot-credentials";

function fixture(options: { available?: boolean; backend?: string; platform?: NodeJS.Platform } = {}) {
	let stored: StoredBotHostCredential | undefined;
	const storage: BotHostCredentialStorage = {
		get: () => stored,
		set: (_key, value) => {
			stored = value;
		},
		delete: () => {
			stored = undefined;
		},
	};
	const encryption: BotHostEncryption = {
		isEncryptionAvailable: () => options.available ?? true,
		getSelectedStorageBackend: () => options.backend ?? "gnome_libsecret",
		encryptString: value => Buffer.from(`encrypted:${value}`),
		decryptString: value => value.toString().replace(/^encrypted:/, ""),
	};
	const store = new BotHostCredentialStore(storage, encryption, options.platform ?? "darwin");
	return { store, storage, encryption, stored: () => stored };
}

describe("BotHostCredentialStore", () => {
	it("persists only an encrypted token and restores a normalized connection", () => {
		const current = fixture();
		current.store.write({ baseUrl: "https://bot.example///", token: "secret-token" });

		expect(current.stored()).toEqual({
			baseUrl: "https://bot.example",
			encryptedToken: Buffer.from("encrypted:secret-token").toString("base64"),
		});
		expect(JSON.stringify(current.stored())).not.toContain("secret-token");
		expect(current.store.read()).toEqual({ baseUrl: "https://bot.example", token: "secret-token" });

		current.store.clear();
		expect(current.store.read()).toBeNull();
	});

	it("fails closed when OS encryption is unavailable", () => {
		const current = fixture();
		current.store.write({ baseUrl: "https://bot.example", token: "secret-token" });
		current.encryption.isEncryptionAvailable = () => false;
		expect(current.store.read()).toBeNull();

		const blocked = fixture({ available: false });
		expect(() => blocked.store.write({ baseUrl: "https://bot.example", token: "secret-token" })).toThrow(
			"Secure credential storage is unavailable.",
		);
		expect(blocked.stored()).toBeUndefined();
		blocked.storage.set("botHost", {
			baseUrl: "https://bot.example",
			encryptedToken: Buffer.from("encrypted:secret-token").toString("base64"),
		});
		expect(blocked.store.read()).toBeNull();
	});

	it("rejects Linux basic_text storage instead of persisting a plaintext-equivalent token", () => {
		const current = fixture({ platform: "linux", backend: "basic_text" });
		expect(() => current.store.write({ baseUrl: "https://bot.example", token: "secret-token" })).toThrow(
			"Secure credential storage is unavailable.",
		);
		expect(current.stored()).toBeUndefined();

		current.storage.set("botHost", {
			baseUrl: "https://bot.example",
			encryptedToken: Buffer.from("encrypted:secret-token").toString("base64"),
		});
		expect(current.store.read()).toBeNull();
	});

	it("returns no credential when the encrypted payload cannot be decrypted", () => {
		const current = fixture();
		const decryptString = vi.fn(() => {
			throw new Error("keychain unavailable");
		});
		current.encryption.decryptString = decryptString;
		current.storage.set("botHost", {
			baseUrl: "https://bot.example",
			encryptedToken: Buffer.from("ciphertext").toString("base64"),
		});

		expect(current.store.read()).toBeNull();
		expect(decryptString).toHaveBeenCalledTimes(1);
	});
});
