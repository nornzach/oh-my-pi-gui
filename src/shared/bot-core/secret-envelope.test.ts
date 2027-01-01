import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalSecretEnvelope, type SafeStorageLike } from "./secret-envelope";

const tmpDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-secret-envelope-test-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("LocalSecretEnvelope (Tier-1 at-rest AEAD encryption)", () => {
	it("encrypts and decrypts with AES-256-GCM using a persisted 0o600 key file across restarts", async () => {
		const dir = await makeTempDir();
		const dbPath = path.join(dir, "bots.sqlite");
		const env1 = new LocalSecretEnvelope(dbPath);

		const plaintext = JSON.stringify({ botToken: "xoxb-super-secret-123", appToken: "xapp-secret-456" });
		const ct1 = env1.encrypt(plaintext);
		const ct2 = env1.encrypt(plaintext);

		expect(ct1.startsWith("enc:gcm:v1:")).toBe(true);
		// Random IV ensures identical plaintexts yield distinct ciphertexts.
		expect(ct1).not.toBe(ct2);
		expect(env1.isEncrypted(ct1)).toBe(true);
		expect(env1.decrypt(ct1)).toBe(plaintext);
		expect(env1.tryDecrypt(ct1)).toEqual({ ok: true, value: plaintext });
		expect(env1.hasUnreadableCiphertext(ct1)).toBe(false);

		// Key file exists on disk with restricted permissions on POSIX.
		const keyPath = path.join(dir, ".omp-store.key");
		const stat = await fs.stat(keyPath);
		expect(stat.isFile()).toBe(true);
		if (process.platform !== "win32") {
			expect(stat.mode & 0o777).toBe(0o600);
		}

		// Re-opening a new LocalSecretEnvelope against the same dbPath reads the persisted key and decrypts cleanly.
		const env2 = new LocalSecretEnvelope(dbPath);
		expect(env2.decrypt(ct1)).toBe(plaintext);
		expect(env2.decrypt(ct2)).toBe(plaintext);
	});

	it("rejects tampered IV, auth tag, ciphertext, and malformed envelopes fail-closed", async () => {
		const dir = await makeTempDir();
		const dbPath = path.join(dir, "bots.sqlite");
		const env = new LocalSecretEnvelope(dbPath);
		const encrypted = env.encrypt("top-secret-bearer-token");
		const [ivB64, tagB64, ctB64] = encrypted.slice("enc:gcm:v1:".length).split(":");

		// Flip a byte in ciphertext
		const ctBuf = Buffer.from(ctB64!, "base64");
		ctBuf[0] = ctBuf[0]! ^ 0xff;
		const tamperedCt = `enc:gcm:v1:${ivB64}:${tagB64}:${ctBuf.toString("base64")}`;
		expect(env.decrypt(tamperedCt)).toBeNull();
		expect(env.tryDecrypt(tamperedCt)).toEqual({ ok: false, unreadable: true });
		expect(env.hasUnreadableCiphertext(tamperedCt)).toBe(true);

		// Flip a byte in auth tag
		const tagBuf = Buffer.from(tagB64!, "base64");
		tagBuf[0] = tagBuf[0]! ^ 0x01;
		const tamperedTag = `enc:gcm:v1:${ivB64}:${tagBuf.toString("base64")}:${ctB64}`;
		expect(env.decrypt(tamperedTag)).toBeNull();

		// Truncated IV length
		const badIv = `enc:gcm:v1:${Buffer.alloc(4).toString("base64")}:${tagB64}:${ctB64}`;
		expect(env.decrypt(badIv)).toBeNull();

		// Malformed part count
		expect(env.decrypt("enc:gcm:v1:only-two-parts:abc")).toBeNull();

		// Reading ciphertext without any key file on disk must NOT create a new key file and must return null.
		const otherDir = await makeTempDir();
		const envNoKey = new LocalSecretEnvelope(path.join(otherDir, "bots.sqlite"));
		expect(envNoKey.decrypt(encrypted)).toBeNull();
		expect(envNoKey.hasUnreadableCiphertext(encrypted)).toBe(true);
		await expect(fs.stat(path.join(otherDir, ".omp-store.key"))).rejects.toThrow();
	});

	it("prefers Electron safeStorage when available, falls back to GCM when unavailable/throwing, and transparently reads legacy plaintext", async () => {
		const dir = await makeTempDir();
		const dbPath = path.join(dir, "bots.sqlite");
		const mockSafeStorage: SafeStorageLike = {
			isEncryptionAvailable: vi.fn(() => true),
			encryptString: vi.fn((text: string) => Buffer.from(`ss:${text}`, "utf8")),
			decryptString: vi.fn((buf: Buffer) => {
				const str = buf.toString("utf8");
				if (!str.startsWith("ss:")) throw new Error("bad safeStorage blob");
				return str.slice(3);
			}),
		};

		const ssEnv = new LocalSecretEnvelope(dbPath, { safeStorage: mockSafeStorage });
		const ssCipher = ssEnv.encrypt("my-oauth-secret");
		expect(ssCipher.startsWith("enc:ss:v1:")).toBe(true);
		expect(ssEnv.isEncrypted(ssCipher)).toBe(true);
		expect(ssEnv.decrypt(ssCipher)).toBe("my-oauth-secret");

		// Without safeStorage, enc:ss:v1: is reported unreadable (never leaks raw base64 as plaintext).
		const plainEnv = new LocalSecretEnvelope(dbPath);
		expect(plainEnv.decrypt(ssCipher)).toBeNull();
		expect(plainEnv.hasUnreadableCiphertext(ssCipher)).toBe(true);

		// When safeStorage throws during encrypt, falls back seamlessly to AES-256-GCM key file.
		const failingSafeStorage: SafeStorageLike = {
			isEncryptionAvailable: () => true,
			encryptString: () => {
				throw new Error("keychain locked");
			},
			decryptString: () => {
				throw new Error("keychain locked");
			},
		};
		const fallbackEnv = new LocalSecretEnvelope(dbPath, { safeStorage: failingSafeStorage });
		const fallbackCipher = fallbackEnv.encrypt("fallback-secret");
		expect(fallbackCipher.startsWith("enc:gcm:v1:")).toBe(true);
		expect(fallbackEnv.decrypt(fallbackCipher)).toBe("fallback-secret");

		// Legacy unencrypted plaintext passes through transparently for upgrade migration.
		const legacyPlaintext = '{"telegram":{"token":"legacy-123"}}';
		expect(plainEnv.isEncrypted(legacyPlaintext)).toBe(false);
		expect(plainEnv.hasUnreadableCiphertext(legacyPlaintext)).toBe(false);
		expect(plainEnv.decrypt(legacyPlaintext)).toBe(legacyPlaintext);
		expect(plainEnv.tryDecrypt(legacyPlaintext)).toEqual({ ok: true, value: legacyPlaintext });
	});

	it("supports ephemeral in-memory keys for :memory: databases and throws on corrupt on-disk key files", async () => {
		const memEnv = new LocalSecretEnvelope(":memory:");
		const enc = memEnv.encrypt("ephemeral-secret");
		expect(enc.startsWith("enc:gcm:v1:")).toBe(true);
		expect(memEnv.decrypt(enc)).toBe("ephemeral-secret");

		const dir = await makeTempDir();
		const dbPath = path.join(dir, "bots.sqlite");
		await fs.writeFile(path.join(dir, ".omp-store.key"), "not-valid-base64!!!", "utf8");
		const corruptEnv = new LocalSecretEnvelope(dbPath);
		expect(() => corruptEnv.encrypt("should-fail")).toThrow(/Corrupt secret envelope key file/i);
	});
});
