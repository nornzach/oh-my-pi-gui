import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	BitwardenCliProvider,
	buildExternalVaultProviderStatus,
	createExternalVaultProvider,
	type ExternalVaultExecFile,
	OnePasswordCliProvider,
} from "./external-vault-providers";
import { BotSecretVault } from "./secret-vault";

describe("ExternalVaultProviders (1Password op + Bitwarden bw)", () => {
	describe("OnePasswordCliProvider", () => {
		it("probes availability via `op whoami --format=json`, caches for 30s, and passes OP_SERVICE_ACCOUNT_TOKEN via env only", async () => {
			let nowMs = 1_000_000;
			const calls: Array<{ file: string; args: readonly string[]; env: Record<string, string | undefined> }> = [];
			const execFile: ExternalVaultExecFile = vi.fn(async (file, args, opts) => {
				calls.push({ file, args, env: opts.env });
				return {
					exitCode: 0,
					stdout: JSON.stringify({ email: "alice@example.com", url: "https://my.1password.com" }),
					stderr: "",
				};
			});

			const provider = new OnePasswordCliProvider(
				{ serviceAccountToken: "ops_secret_token_12345", vault: "Engineering" },
				{ execFile, now: () => nowMs, baseEnv: { PATH: "/usr/bin" } },
			);

			expect(await provider.isAvailable()).toBe(true);
			// Second call within 30s hits TTL cache without re-spawning.
			nowMs += 10_000;
			const cached = await provider.probeStatus();
			expect(cached.available).toBe(true);
			expect(cached.detail).toContain("alice@example.com");
			expect(cached.error).toBeNull();
			expect(calls).toHaveLength(1);
			expect(calls[0]!.args).toEqual(["whoami", "--format=json"]);
			expect(calls[0]!.env.OP_SERVICE_ACCOUNT_TOKEN).toBe("ops_secret_token_12345");
			expect(calls[0]!.args.join(" ")).not.toContain("ops_secret_token_12345");

			// After 30s TTL expires, re-probes.
			nowMs += 31_000;
			expect(await provider.isAvailable()).toBe(true);
			expect(calls).toHaveLength(2);
		});

		it("handles ENOENT and locked/unauthenticated states cleanly", async () => {
			const missingExec: ExternalVaultExecFile = vi.fn(async () => ({
				exitCode: 1,
				errorCode: "ENOENT",
				stdout: "",
				stderr: "spawn op ENOENT",
			}));
			const missing = new OnePasswordCliProvider(undefined, { execFile: missingExec });
			const missingStatus = await missing.probeStatus();
			expect(missingStatus).toMatchObject({ available: false, installed: false, authenticated: false });
			expect(missingStatus.error).toContain("not found");

			const lockedExec: ExternalVaultExecFile = vi.fn(async () => ({
				exitCode: 1,
				stdout: "",
				stderr: "[ERROR] account is not signed in",
			}));
			const locked = new OnePasswordCliProvider(undefined, { execFile: lockedExec });
			const lockedStatus = await locked.probeStatus();
			expect(lockedStatus).toMatchObject({ available: false, installed: true, authenticated: false });
			expect(lockedStatus.error).toContain("not signed in");
		});

		it("lists origin-matched login metadata only, enforces strict origin check, separates `--otp` from `--fields`, and blocks flag injection", async () => {
			const calls: Array<readonly string[]> = [];
			const execFile: ExternalVaultExecFile = vi.fn(async (_file, args) => {
				calls.push(args);
				if (args[0] === "item" && args[1] === "list") {
					return {
						exitCode: 0,
						stdout: JSON.stringify([
							{
								id: "abc123item",
								title: "GitHub Work",
								additional_information: "octocat",
								tags: ["totp"],
								urls: [{ href: "https://github.com/login" }],
							},
							{
								id: "other999item",
								title: "Linear",
								additional_information: "dev@linear.app",
								urls: [{ href: "https://linear.app" }],
							},
							{
								id: "--flag-injection",
								title: "Malicious",
								urls: [{ href: "https://github.com" }],
							},
						]),
						stderr: "",
					};
				}
				if (args[0] === "item" && args[1] === "get" && args.includes("--otp")) {
					// Must NEVER combine `--otp` with `--fields`!
					expect(args).not.toContain("--fields");
					return { exitCode: 0, stdout: "482910\n", stderr: "" };
				}
				if (args[0] === "item" && args[1] === "get" && args.includes("purpose=PASSWORD")) {
					expect(args).not.toContain("--otp");
					return { exitCode: 0, stdout: JSON.stringify({ value: "op-super-secret-pass" }), stderr: "" };
				}
				if (args[0] === "item" && args[1] === "get" && args.includes("purpose=USERNAME")) {
					return { exitCode: 0, stdout: JSON.stringify({ value: "octocat" }), stderr: "" };
				}
				return { exitCode: 1, stdout: "", stderr: "unexpected" };
			});

			const provider = new OnePasswordCliProvider({ vault: "Work Vault" }, { execFile });

			// Rejects flag-like vault in constructor
			expect(() => new OnePasswordCliProvider({ vault: "--evil" }, { execFile })).toThrow(
				/Invalid 1Password vault/i,
			);

			const logins = await provider.listLoginsForOrigin("https://github.com/settings");
			expect(logins).toEqual([
				{
					id: "abc123item",
					label: "GitHub Work",
					username: "octocat",
					allowedOrigins: ["https://github.com"],
					hasTotp: true,
				},
			]);

			// Resolves password, username, and TOTP cleanly for matching origin
			expect(await provider.resolveSecret("abc123item", "https://github.com", "password")).toBe(
				"op-super-secret-pass",
			);
			expect(await provider.resolveSecret("abc123item", "https://github.com", "username")).toBe("octocat");
			expect(await provider.resolveSecret("abc123item", "https://github.com", "totp")).toBe("482910");

			// Blocks flag-injection itemId before spawning any subprocess
			const callsBefore = calls.length;
			await expect(provider.resolveSecret("--account=evil", "https://github.com", "password")).rejects.toThrow(
				/Invalid 1Password item/i,
			);
			expect(calls.length).toBe(callsBefore);

			// Blocks cross-origin resolution
			await expect(provider.resolveSecret("abc123item", "https://evil.example.com", "password")).rejects.toThrow(
				/not permitted for origin/i,
			);
			await expect(provider.resolveSecret("other999item", "https://github.com", "password")).rejects.toThrow(
				/not permitted for origin/i,
			);
		});
	});

	describe("BitwardenCliProvider", () => {
		it("checks `bw status --raw`, passes BW_SESSION strictly via env (never argv), strips raw secrets on list, and resolves JIT", async () => {
			const calls: Array<{ args: readonly string[]; env: Record<string, string | undefined> }> = [];
			const itemUuid = "a1b2c3d4-e5f6-7890-abcd-ef1234567890";
			const execFile: ExternalVaultExecFile = vi.fn(async (_file, args, opts) => {
				calls.push({ args, env: opts.env });
				if (args[0] === "status") {
					return {
						exitCode: 0,
						stdout: JSON.stringify({ status: "unlocked", userEmail: "bob@example.com" }),
						stderr: "",
					};
				}
				if (args[0] === "list" && args[1] === "items") {
					return {
						exitCode: 0,
						stdout: JSON.stringify([
							{
								id: itemUuid,
								type: 1,
								name: "GitLab Corp",
								login: {
									username: "bob",
									password: "RAW_PASSWORD_MUST_BE_STRIPPED",
									totp: "JBSWY3DPEHPK3PXP",
									uris: [
										{ uri: "https://gitlab.example.com/users/sign_in", match: 0 },
										{ uri: "https://ignored.example.com", match: 5 }, // Never match
									],
								},
							},
							{
								id: "11111111-2222-3333-4444-555555555555",
								type: 2, // Secure Note — must be ignored
								name: "Secret Note",
							},
						]),
						stderr: "",
					};
				}
				if (args[0] === "get" && args[1] === "password") {
					return { exitCode: 0, stdout: "bw-live-secret-pw\n", stderr: "" };
				}
				if (args[0] === "get" && args[1] === "totp") {
					return { exitCode: 0, stdout: "918273\n", stderr: "" };
				}
				return { exitCode: 1, stdout: "", stderr: "unexpected" };
			});

			const provider = new BitwardenCliProvider(
				{ sessionToken: "bw_session_secret_xyz" },
				{ execFile, baseEnv: { PATH: "/usr/bin" } },
			);

			expect(await provider.isAvailable()).toBe(true);
			const logins = await provider.listLoginsForOrigin("https://gitlab.example.com");
			expect(logins).toEqual([
				{
					id: itemUuid,
					label: "GitLab Corp",
					username: "bob",
					allowedOrigins: ["https://gitlab.example.com"],
					hasTotp: true,
				},
			]);
			// Ensure raw password & totp seed were stripped completely from returned metadata
			expect(JSON.stringify(logins)).not.toContain("RAW_PASSWORD_MUST_BE_STRIPPED");
			expect(JSON.stringify(logins)).not.toContain("JBSWY3DPEHPK3PXP");

			// `match: 5` (Never) URI must NOT match
			expect(await provider.listLoginsForOrigin("https://ignored.example.com")).toEqual([]);

			// Resolve password and totp JIT
			expect(await provider.resolveSecret(itemUuid, "https://gitlab.example.com", "password")).toBe(
				"bw-live-secret-pw",
			);
			expect(await provider.resolveSecret(itemUuid, "https://gitlab.example.com", "totp")).toBe("918273");

			// Verify BW_SESSION was passed strictly via env and NEVER in argv (`--session`)
			for (const call of calls) {
				expect(call.env.BW_SESSION).toBe("bw_session_secret_xyz");
				expect(call.args).not.toContain("--session");
				expect(call.args.join(" ")).not.toContain("bw_session_secret_xyz");
			}

			// Reject flag injection and wrong origin
			await expect(
				provider.resolveSecret("--session=evil", "https://gitlab.example.com", "password"),
			).rejects.toThrow(/Invalid Bitwarden item/i);
			await expect(provider.resolveSecret(itemUuid, "https://evil.com", "password")).rejects.toThrow(
				/not permitted for origin/i,
			);
		});

		it("integrates cleanly with BotSecretVault.registerProvider and buildExternalVaultProviderStatus", async () => {
			const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ext-vault-test-"));
			try {
				const execFile: ExternalVaultExecFile = vi.fn(async (_file, args) => {
					if (args[0] === "whoami")
						return { exitCode: 0, stdout: JSON.stringify({ email: "ops@corp.io" }), stderr: "" };
					if (args[0] === "item" && args[1] === "list") {
						return {
							exitCode: 0,
							stdout: JSON.stringify([
								{
									id: "opItem42",
									title: "Stripe Dashboard",
									additional_information: "finance@corp.io",
									urls: [{ href: "https://dashboard.stripe.com" }],
								},
							]),
							stderr: "",
						};
					}
					if (args[0] === "item" && args[1] === "get") {
						return { exitCode: 0, stdout: JSON.stringify({ value: "stripe-vault-pw" }), stderr: "" };
					}
					return { exitCode: 1, stdout: "", stderr: "" };
				});

				const status = await buildExternalVaultProviderStatus(
					"1password",
					{ enabled: true, vault: "Finance", serviceAccountToken: "ops_token_abc" },
					{ execFile, now: () => 555_000 },
				);
				expect(status).toEqual({
					id: "1password",
					label: "1Password CLI (op)",
					enabled: true,
					available: true,
					configured: true,
					binaryPath: null,
					vault: "Finance",
					hasToken: true,
					lastCheckedAt: 555_000,
					error: null,
				});

				const vault = new BotSecretVault(tmpDir);
				const provider = createExternalVaultProvider("1password", { vault: "Finance" }, { execFile });
				vault.registerProvider(provider);

				const discovered = await vault.listLoginsForOrigin("https://dashboard.stripe.com");
				expect(discovered).toHaveLength(1);
				expect(discovered[0]?.keyName).toBe("provider:1password:opItem42");

				const resolved = await vault.resolveLoginSecretForOrigin(
					"provider:1password:opItem42",
					"https://dashboard.stripe.com",
					"password",
				);
				expect(resolved.value).toBe("stripe-vault-pw");
			} finally {
				await fs.rm(tmpDir, { recursive: true, force: true });
			}
		});
	});
});
