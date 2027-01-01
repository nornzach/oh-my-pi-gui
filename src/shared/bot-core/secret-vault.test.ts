import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BotSecretVault,
	computeSecretMaskedHint,
	formatExternalVaultKeyName,
	isValidVaultKeyName,
	isVaultScopePermittedForBot,
	redactPreservingVaultPlaceholders,
	type VaultCredentialProvider,
} from "./secret-vault";

const tmpDirs: string[] = [];

async function makeTempVaultDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-secret-vault-test-"));
	tmpDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("BotSecretVault (encrypted at-rest secret vault)", () => {
	it("encrypts secrets with AES-256-GCM on disk (0o600), hides plaintext from disk & metadata, and supports reload + delete", async () => {
		const dir = await makeTempVaultDir();
		const vault = new BotSecretVault(dir);

		// Before any writes, reads return empty cleanly without creating files.
		expect(await vault.listSecrets()).toEqual([]);
		expect(await vault.hasSecret("OPENAI_API_KEY")).toBe(false);
		expect(await vault.getSecretValues()).toEqual({});
		expect(await vault.deleteSecret("OPENAI_API_KEY")).toBe(false);

		const secretValue = "sk-proj-superSecretTokenValue9876543210abcd";
		const shortSecret = "tiny12";

		const meta1 = await vault.setSecret("OPENAI_API_KEY", secretValue, {
			description: "OpenAI API key for evaluation script",
			scope: "bot-lab",
		});
		expect(meta1.keyName).toBe("OPENAI_API_KEY");
		expect(meta1.description).toBe("OpenAI API key for evaluation script");
		expect(meta1.scope).toBe("bot-lab");
		expect(meta1.maskedHint).toBe("sk-...abcd");
		expect(JSON.stringify(meta1)).not.toContain(secretValue);

		const meta2 = await vault.setSecret("SHORT_PIN", shortSecret, {
			description: "Short token",
		});
		expect(meta2.maskedHint).toBe("••••");
		expect(meta2.scope).toBe("global");

		// Verify raw disk files contain zero plaintext and use 0o600 permissions on POSIX.
		const rawDisk = await fs.readFile(path.join(dir, "secrets.enc.json"), "utf8");
		expect(rawDisk).not.toContain(secretValue);
		expect(rawDisk).not.toContain(shortSecret);
		expect(rawDisk).toContain('"backend": "aes-256-gcm"');

		if (process.platform !== "win32") {
			const keyStat = await fs.stat(path.join(dir, ".vault.key"));
			const storeStat = await fs.stat(path.join(dir, "secrets.enc.json"));
			expect(keyStat.mode & 0o777).toBe(0o600);
			expect(storeStat.mode & 0o777).toBe(0o600);
		}

		// A fresh BotSecretVault instance reading the same directory decrypts cleanly.
		const reopened = new BotSecretVault(dir);
		expect(await reopened.hasSecret("OPENAI_API_KEY")).toBe(true);
		const listed = await reopened.listSecrets();
		expect(listed.map(item => item.keyName)).toEqual(["OPENAI_API_KEY", "SHORT_PIN"]);
		expect(JSON.stringify(listed)).not.toContain(secretValue);

		const subset = await reopened.getSecretValues(["OPENAI_API_KEY"]);
		expect(subset).toEqual({ OPENAI_API_KEY: secretValue });

		const all = await reopened.getSecretValues();
		expect(all).toEqual({ OPENAI_API_KEY: secretValue, SHORT_PIN: shortSecret });

		// Updating preserves createdAt while refreshing maskedHint and updatedAt.
		const updated = await reopened.setSecret("OPENAI_API_KEY", "sk-proj-rotatedSecretValue11112222wxyz");
		expect(updated.createdAt).toBe(meta1.createdAt);
		expect(updated.maskedHint).toBe("sk-...wxyz");
		expect(updated.description).toBe("OpenAI API key for evaluation script");

		// Deleting removes the key completely.
		expect(await reopened.deleteSecret("OPENAI_API_KEY")).toBe(true);
		expect(await reopened.hasSecret("OPENAI_API_KEY")).toBe(false);
		expect(await reopened.deleteSecret("OPENAI_API_KEY")).toBe(false);
		expect((await reopened.listSecrets()).map(i => i.keyName)).toEqual(["SHORT_PIN"]);
	});

	it("supports custom encryptBytes/decryptBytes hooks (e.g. Electron safeStorage) without creating a .vault.key file", async () => {
		const dir = await makeTempVaultDir();
		let encryptCalls = 0;
		let decryptCalls = 0;

		// Simple reversible XOR transform to verify custom hook execution.
		const xorMask = 0x5a;
		const customOptions = {
			encryptBytes: (buf: Buffer) => {
				encryptCalls += 1;
				return Buffer.from(buf.map(byte => byte ^ xorMask));
			},
			decryptBytes: (buf: Buffer) => {
				decryptCalls += 1;
				return Buffer.from(buf.map(byte => byte ^ xorMask));
			},
		};

		const vault = new BotSecretVault(dir, customOptions);
		await vault.setSecret("GITHUB_TOKEN", "ghp_customHookSecretValue1234567890", {
			description: "GitHub PAT",
			scope: "mcp:github",
		});

		expect(encryptCalls).toBe(1);
		// Master key file must NOT be created when custom encryption backend is active.
		await expect(fs.stat(path.join(dir, ".vault.key"))).rejects.toThrow();

		const rawDisk = await fs.readFile(path.join(dir, "secrets.enc.json"), "utf8");
		expect(rawDisk).not.toContain("ghp_customHookSecretValue1234567890");
		expect(rawDisk).toContain('"backend": "custom"');

		const values = await vault.getSecretValues(["GITHUB_TOKEN"]);
		expect(values.GITHUB_TOKEN).toBe("ghp_customHookSecretValue1234567890");
		expect(decryptCalls).toBe(1);

		// Mismatched custom options (only one hook) must throw immediately.
		expect(() => new BotSecretVault(dir, { encryptBytes: buf => buf })).toThrow(
			/both encryptBytes and decryptBytes/i,
		);
	});

	it("redacts stored secrets >= 6 chars (longest-first + URL-encoded) and skips short values < 6 chars", async () => {
		const dir = await makeTempVaultDir();
		const vault = new BotSecretVault(dir);

		await vault.setSecret("API_BASE_TOKEN", "superSecretToken+with/slash=123");
		await vault.setSecret("API_SUB_TOKEN", "superSecretToken");
		await vault.setSecret("TINY_VAL", "12345"); // 5 chars (< 6), should not over-redact arbitrary numbers

		const rawOutput = [
			"Header: Bearer superSecretToken+with/slash=123",
			`Query: token=${encodeURIComponent("superSecretToken+with/slash=123")}`,
			"Sub: superSecretToken",
			"Order: 12345",
		].join("\n");

		const redacted = await vault.redactSecrets(rawOutput);
		expect(redacted).toContain("Header: Bearer [VAULT:API_BASE_TOKEN]");
		expect(redacted).toContain("Query: token=[VAULT:API_BASE_TOKEN]");
		expect(redacted).toContain("Sub: [VAULT:API_SUB_TOKEN]");
		expect(redacted).toContain("Order: 12345");
		expect(redacted).not.toContain("superSecretToken");
	});

	it("rejects invalid env-unsafe key names, empty values, and tampered ciphertext", async () => {
		const dir = await makeTempVaultDir();
		const vault = new BotSecretVault(dir);

		for (const badKey of ["", "a", "lowercase_key", "1STARTS_WITH_NUM", "HAS-HYPHEN", "HAS SPACE", "A".repeat(65)]) {
			expect(isValidVaultKeyName(badKey)).toBe(false);
			await expect(vault.setSecret(badKey, "valid-secret-value-1234")).rejects.toThrow(/Invalid secret key name/i);
		}
		await expect(vault.setSecret("VALID_KEY", "")).rejects.toThrow(/non-empty/i);

		expect(computeSecretMaskedHint("short")).toBe("••••");
		expect(computeSecretMaskedHint("abcdefghijkl1234")).toBe("••••1234");
		expect(computeSecretMaskedHint("sk-1234567890abcd")).toBe("sk-...abcd");

		// AES-256-GCM auth tag + AAD detects tampering cleanly.
		await vault.setSecret("STRIPE_KEY", "sk_live_tamperTestSecret123456");
		const storePath = path.join(dir, "secrets.enc.json");
		const parsed = JSON.parse(await fs.readFile(storePath, "utf8")) as {
			entries: Record<string, { ciphertext: string }>;
		};
		const orig = Buffer.from(parsed.entries.STRIPE_KEY!.ciphertext, "base64");
		orig[0] = orig[0]! ^ 0xff;
		parsed.entries.STRIPE_KEY!.ciphertext = orig.toString("base64");
		await fs.writeFile(storePath, JSON.stringify(parsed), "utf8");

		await expect(vault.getSecretValues(["STRIPE_KEY"])).rejects.toThrow(/Failed to decrypt vault secret/i);
		// redactSecrets degrades safely rather than throwing on a single corrupted entry.
		expect(await vault.redactSecrets("plain log output")).toBe("plain log output");
	});

	it("redactPreservingVaultPlaceholders preserves [VAULT:KEY] tokens while still redacting raw credentials", () => {
		expect(redactPreservingVaultPlaceholders("")).toBe("");
		const sample = [
			'api_key="[VAULT:OPENAI_API_KEY]"',
			"token=[VAULT:GH_TOKEN]",
			"Authorization: Bearer [VAULT:STRIPE_SECRET_KEY]",
			"leaked=sk-ant-api03-abcdef1234567890abcdef",
			'password="superSecretRawPassword123"',
			"Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdef1234567890abcd",
		].join("\n");

		const redacted = redactPreservingVaultPlaceholders(sample);
		expect(redacted).toContain('api_key="[VAULT:OPENAI_API_KEY]"');
		expect(redacted).toContain("token=[VAULT:GH_TOKEN]");
		expect(redacted).toContain("Authorization: Bearer [VAULT:STRIPE_SECRET_KEY]");
		expect(redacted).not.toContain("sk-ant-api03-abcdef1234567890abcdef");
		expect(redacted).not.toContain("superSecretRawPassword123");
		expect(redacted).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
		expect(redacted).toContain("[REDACTED]");
	});

	it("merges registered read-only VaultCredentialProviders into listLoginsForOrigin and resolveSecretForOrigin (M11)", async () => {
		const dir = await makeTempVaultDir();
		const vault = new BotSecretVault(dir);

		await vault.setSecret("LOCAL_GH", "local-gh-password-1234", {
			description: "Local GitHub login",
			kind: "login",
			username: "local@example.com",
			allowedOrigins: ["https://github.com"],
		});

		const opProvider: VaultCredentialProvider = {
			id: "1password",
			label: "1Password CLI",
			isAvailable: async () => true,
			listLoginsForOrigin: async _origin => [
				{
					id: "item-gh-1",
					label: "Work GitHub",
					username: "zach@corp.com",
					allowedOrigins: ["https://github.com"],
					hasTotp: true,
				},
				{
					id: "item-evil-cross",
					label: "Other site leaked by provider",
					username: "other@evil.com",
					allowedOrigins: ["https://other.example.com"],
					hasTotp: false,
				},
			],
			resolveSecret: async (id, _origin, field) => {
				if (id !== "item-gh-1") throw new Error("Not found");
				if (field === "username") return "zach@corp.com";
				if (field === "totp") return "654321";
				return "op-super-secret-password-999";
			},
		};

		const brokenProvider: VaultCredentialProvider = {
			id: "broken-cli",
			label: "Broken CLI",
			isAvailable: async () => {
				throw new Error("CLI crashed");
			},
			listLoginsForOrigin: async () => [],
			resolveSecret: async () => "",
		};

		const unregisterOp = vault.registerProvider(opProvider);
		const unregisterBroken = vault.registerProvider(brokenProvider);
		expect(vault.listProviders()).toEqual([
			{ id: "1password", label: "1Password CLI" },
			{ id: "broken-cli", label: "Broken CLI" },
		]);

		// Merges local + matching external provider entries while filtering mismatched origins & surviving broken providers
		const logins = await vault.listLoginsForOrigin("https://login.github.com/session");
		expect(logins).toHaveLength(2);
		expect(logins.find(l => l.keyName === "LOCAL_GH")).toEqual({
			keyName: "LOCAL_GH",
			description: "Local GitHub login",
			username: "local@example.com",
			kind: "login",
			allowedOrigins: ["https://github.com"],
			hasTotp: false,
		});
		const extKey = formatExternalVaultKeyName("1password", "item-gh-1");
		expect(logins.find(l => l.keyName === extKey)).toEqual({
			keyName: extKey,
			description: "Work GitHub",
			username: "zach@corp.com",
			kind: "login",
			allowedOrigins: ["https://github.com"],
			hasTotp: true,
			providerId: "1password",
			providerLabel: "1Password CLI",
		});

		// Resolves both local and external provider secrets via resolveSecretForOrigin with strict origin verification
		const localResolved = await vault.resolveSecretForOrigin("LOCAL_GH", "https://github.com/login", "password");
		expect(localResolved.value).toBe("local-gh-password-1234");

		const extPassword = await vault.resolveSecretForOrigin(extKey, "https://github.com/login", "password");
		expect(extPassword).toEqual({
			value: "op-super-secret-password-999",
			origin: "https://github.com",
			keyName: extKey,
		});
		const extTotp = await vault.resolveSecretForOrigin(extKey, "https://github.com/2fa", "totp");
		expect(extTotp.value).toBe("654321");

		// Rejects origin mismatch for external provider entries
		await expect(vault.resolveSecretForOrigin(extKey, "https://evil.com/login", "password")).rejects.toThrow(
			/not permitted/i,
		);

		// Unregister removes provider cleanly
		unregisterOp();
		unregisterBroken();
		expect(vault.listProviders()).toEqual([]);
		expect((await vault.listLoginsForOrigin("https://github.com")).map(l => l.keyName)).toEqual(["LOCAL_GH"]);
		await expect(vault.resolveSecretForOrigin(extKey, "https://github.com/login", "password")).rejects.toThrow(
			/not registered/i,
		);
	});

	it("enforces botId scope filtering (P1-04), supports metadata-only updateSecretMeta (F-18), preserves/re-encrypts TOTP across backends and redacts TOTP + plus-form variants (P2-31)", async () => {
		const dir = await makeTempVaultDir();
		const vault = new BotSecretVault(dir);

		// P1-04: Scope helper & filtering on listSecrets, listLoginsForOrigin, resolveLoginSecretForOrigin, getSecretValues
		expect(isVaultScopePermittedForBot("global", "bot-a")).toBe(true);
		expect(isVaultScopePermittedForBot("*", "bot-a")).toBe(true);
		expect(isVaultScopePermittedForBot("bot-a", "bot-a")).toBe(true);
		expect(isVaultScopePermittedForBot("bot:bot-a", "bot-a")).toBe(true);
		expect(isVaultScopePermittedForBot("bot-b", "bot-a")).toBe(false);
		expect(isVaultScopePermittedForBot("bot:bot-b", "bot-a")).toBe(false);

		await vault.setSecret("GLOBAL_LOGIN", "global-pass-with spaces!", {
			kind: "login",
			username: "global@example.com",
			allowedOrigins: ["https://app.example.com"],
			scope: "global",
			totpSecret: "JBSW Y3DP EHPK 3PXP",
		});
		await vault.setSecret("BOT_A_LOGIN", "bota-only-password-99", {
			kind: "login",
			username: "a@example.com",
			allowedOrigins: ["https://app.example.com"],
			scope: "bot-a",
		});
		await vault.setSecret("BOT_B_SECRET", "botb-only-token-88", {
			kind: "api_key",
			scope: "bot:bot-b",
		});

		expect((await vault.listSecrets({ botId: "bot-a" })).map(s => s.keyName)).toEqual([
			"BOT_A_LOGIN",
			"GLOBAL_LOGIN",
		]);
		expect((await vault.listSecrets({ botId: "bot-b" })).map(s => s.keyName)).toEqual([
			"BOT_B_SECRET",
			"GLOBAL_LOGIN",
		]);
		expect(
			(await vault.listLoginsForOrigin("https://app.example.com", { botId: "bot-b" })).map(l => l.keyName),
		).toEqual(["GLOBAL_LOGIN"]);
		await expect(
			vault.resolveLoginSecretForOrigin("BOT_A_LOGIN", "https://app.example.com", "password", { botId: "bot-b" }),
		).rejects.toThrow(/scope/i);
		expect(await vault.getSecretValues(undefined, { botId: "bot-a" })).toEqual({
			BOT_A_LOGIN: "bota-only-password-99",
			GLOBAL_LOGIN: "global-pass-with spaces!",
		});

		// F-18: updateSecretMeta updates description, username, origins, scope, and TOTP without requiring plaintext password re-entry
		const updatedMeta = await vault.updateSecretMeta("BOT_A_LOGIN", {
			description: "Updated Bot A Login",
			username: "a-new@example.com",
			allowedOrigins: ["https://app.example.com", "https://admin.example.com"],
			scope: "global",
			totpSecret: "MFRGGZDFMZTWQ2LK",
		});
		expect(updatedMeta.description).toBe("Updated Bot A Login");
		expect(updatedMeta.username).toBe("a-new@example.com");
		expect(updatedMeta.scope).toBe("global");
		expect(updatedMeta.hasTotp).toBe(true);
		expect(updatedMeta.allowedOrigins).toEqual(["https://app.example.com", "https://admin.example.com"]);
		// Password value itself stayed completely intact
		expect(
			(
				await vault.resolveLoginSecretForOrigin("BOT_A_LOGIN", "https://admin.example.com", "password", {
					botId: "bot-b",
				})
			).value,
		).toBe("bota-only-password-99");
		expect(
			(await vault.resolveLoginSecretForOrigin("BOT_A_LOGIN", "https://admin.example.com", "totp")).value,
		).toMatch(/^\d{6}$/);

		// Clearing TOTP via totpSecret: null works cleanly
		const clearedMeta = await vault.updateSecretMeta("BOT_A_LOGIN", { totpSecret: null });
		expect(Boolean(clearedMeta.hasTotp)).toBe(false);

		// P2-31: redactSecrets redacts decrypted TOTP seeds (raw + spaceless) AND +-form-encoded space variants
		const plusEncoded = encodeURIComponent("global-pass-with spaces!").replace(/%20/g, "+");
		const leakLog = [
			`form=password=${plusEncoded}`,
			"totp_raw=JBSW Y3DP EHPK 3PXP",
			"totp_compact=JBSWY3DPEHPK3PXP",
		].join("\n");
		const redacted = await vault.redactSecrets(leakLog);
		expect(redacted).toContain("form=password=[VAULT:GLOBAL_LOGIN]");
		expect(redacted).toContain("totp_raw=[VAULT:GLOBAL_LOGIN]");
		expect(redacted).toContain("totp_compact=[VAULT:GLOBAL_LOGIN]");
		expect(redacted).not.toContain("global-pass-with");
		expect(redacted).not.toContain("JBSWY3DPEHPK3PXP");

		// P2-31: Switching backend (aes-256-gcm -> custom) during setSecret preserves & re-encrypts totpCiphertext
		const xorMask = 0x3c;
		const customVault = new BotSecretVault(dir, {
			encryptBytes: buf => Buffer.from(buf.map(b => b ^ xorMask)),
			decryptBytes: buf => Buffer.from(buf.map(b => b ^ xorMask)),
		});
		const rotatedMeta = await customVault.setSecret("GLOBAL_LOGIN", "rotated-custom-pass-2026");
		expect(rotatedMeta.hasTotp).toBe(true);
		const totpAfterSwitch = await customVault.resolveLoginSecretForOrigin(
			"GLOBAL_LOGIN",
			"https://app.example.com",
			"totp",
		);
		expect(totpAfterSwitch.value).toMatch(/^\d{6}$/);
		const rawStoreAfterSwitch = JSON.parse(await fs.readFile(path.join(dir, "secrets.enc.json"), "utf8")) as {
			entries: Record<string, { backend: string; totpBackend?: string }>;
		};
		expect(rawStoreAfterSwitch.entries.GLOBAL_LOGIN?.backend).toBe("custom");
		expect(rawStoreAfterSwitch.entries.GLOBAL_LOGIN?.totpBackend).toBe("custom");
	});
});
