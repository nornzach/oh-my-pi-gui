import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	type BotHostCredentialStorage,
	BotHostCredentialStore,
	type BotHostEncryption,
	createFileBackedEncryption,
	type StoredBotHostCredential,
	type StoredSavedRemoteHost,
} from "./bot-credentials";

function fixture(options: { available?: boolean; backend?: string; platform?: NodeJS.Platform } = {}) {
	let stored: StoredBotHostCredential | undefined;
	let savedHosts: StoredSavedRemoteHost[] | undefined;
	const storage = {
		get(key: "botHost" | "savedHosts") {
			return key === "botHost" ? stored : savedHosts;
		},
		set(key: "botHost" | "savedHosts", value: StoredBotHostCredential | StoredSavedRemoteHost[]) {
			if (key === "botHost") stored = value as StoredBotHostCredential;
			else savedHosts = value as StoredSavedRemoteHost[];
		},
		delete(key: "botHost" | "savedHosts") {
			if (key === "botHost") stored = undefined;
			else savedHosts = undefined;
		},
	} as BotHostCredentialStorage;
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

	it("encrypts and decrypts via file-backed AES-256-GCM without OS Keychain prompts", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cred-test-"));
		try {
			const keyPath = path.join(tmpDir, ".bot-host.key");
			const enc = createFileBackedEncryption(keyPath);
			const cipher = enc.encryptString("super-secret-bot-token");
			expect(cipher.toString("utf8")).not.toContain("super-secret-bot-token");
			expect(enc.decryptString(cipher)).toBe("super-secret-bot-token");

			// Reloading from the same key file on restart still decrypts cleanly.
			const enc2 = createFileBackedEncryption(keyPath);
			expect(enc2.decryptString(cipher)).toBe("super-secret-bot-token");

			// Tampering with ciphertext fails GCM authentication cleanly.
			const tampered = Buffer.from(cipher);
			tampered[tampered.length - 1] ^= 0xff;
			expect(() => enc2.decryptString(tampered)).toThrow();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("persists multiple saved remote hosts with encrypted tokens and supports switching/removal", () => {
		const current = fixture();
		current.store.write({
			baseUrl: "http://100.90.162.47:8080",
			token: "token-a",
			name: "Ubuntu Tailscale",
			lastPairingCode: "1D08D6",
			exposureMode: "direct",
		});
		current.store.write({
			baseUrl: "https://vps.example.com",
			token: "token-b",
			name: "Cloud VPS",
			exposureMode: "cloudflare-tunnel",
		});

		const list = current.store.listSavedHosts();
		expect(list).toHaveLength(2);
		expect(list.map(h => h.name)).toEqual(["Cloud VPS", "Ubuntu Tailscale"]);
		expect(JSON.stringify(list)).not.toContain("token-a");
		expect(JSON.stringify(list)).not.toContain("token-b");
		// Pairing codes are short-lived one-time secrets and must never be persisted in plaintext.
		expect(JSON.stringify(list)).not.toContain("1D08D6");
		expect(list.every(h => h.lastPairingCode === null)).toBe(true);

		const ubuntu = list.find(h => h.name === "Ubuntu Tailscale")!;
		const selected = current.store.selectSavedHost(ubuntu.id);
		expect(selected?.baseUrl).toBe("http://100.90.162.47:8080");
		expect(selected?.token).toBe("token-a");
		expect(current.store.read()?.token).toBe("token-a");

		const remaining = current.store.removeSavedHost(ubuntu.id);
		expect(remaining).toHaveLength(1);
		expect(remaining[0]?.name).toBe("Cloud VPS");
		expect(current.store.read()).toBeNull();
	});

	it("marks legacy undecryptable credentials as needsRepair", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cred-legacy-"));
		try {
			const encryption = createFileBackedEncryption(path.join(tmpDir, ".bot-host.key"));
			let active: StoredBotHostCredential | undefined = {
				baseUrl: "http://100.90.162.47:8080",
				encryptedToken: Buffer.from("v10-old-keychain-ciphertext").toString("base64"),
			};
			let saved: StoredSavedRemoteHost[] | undefined;
			const storage: BotHostCredentialStorage = {
				get: ((key: "botHost" | "savedHosts") =>
					key === "botHost" ? active : saved) as BotHostCredentialStorage["get"],
				set: ((key: "botHost" | "savedHosts", value: StoredBotHostCredential | StoredSavedRemoteHost[]) => {
					if (key === "botHost") active = value as StoredBotHostCredential;
					else saved = value as StoredSavedRemoteHost[];
				}) as BotHostCredentialStorage["set"],
				delete: (key: "botHost" | "savedHosts") => {
					if (key === "botHost") active = undefined;
					else saved = undefined;
				},
			};
			const store = new BotHostCredentialStore(storage, encryption, "darwin");
			const hosts = store.listSavedHosts();
			expect(hosts).toHaveLength(1);
			expect(hosts[0]?.needsRepair).toBe(true);
			expect(store.selectSavedHost(hosts[0]!.id)).toBeNull();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
