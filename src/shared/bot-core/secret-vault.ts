import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { BotVaultSecretMeta } from "../bot-protocol";
import { redactBotSecrets } from "./secrets";

export const VAULT_KEY_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

const VAULT_PLACEHOLDER_RE = /\[VAULT:[A-Z][A-Z0-9_]{1,63}\]/g;
const VAULT_STORE_FILENAME = "secrets.enc.json";
const VAULT_MASTER_KEY_FILENAME = ".vault.key";
const AES_KEY_BYTES = 32;
const AES_IV_BYTES = 12;
const MIN_REDACT_VALUE_LENGTH = 6;
const MAX_DESCRIPTION_CHARS = 240;
const MAX_SCOPE_CHARS = 80;

export interface BotSecretVaultOptions {
	/** Optional OS-keychain encryptor (e.g. Electron `safeStorage.encryptString` adapter). */
	encryptBytes?: (buf: Buffer) => Buffer;
	/** Optional OS-keychain decryptor (e.g. Electron `safeStorage.decryptString` adapter). */
	decryptBytes?: (buf: Buffer) => Buffer;
}

export interface BotSecretMetaInput {
	description?: string;
	scope?: string;
}

interface VaultStoredEntry {
	keyName: string;
	description: string;
	scope: string;
	maskedHint: string;
	backend: "custom" | "aes-256-gcm";
	ciphertext: string;
	iv?: string;
	tag?: string;
	createdAt: number;
	updatedAt: number;
}

interface VaultStoreFile {
	version: 1;
	entries: Record<string, VaultStoredEntry>;
}

function isEnoent(err: unknown): boolean {
	return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "ENOENT");
}

function isEexist(err: unknown): boolean {
	return Boolean(err && typeof err === "object" && "code" in err && (err as { code?: unknown }).code === "EEXIST");
}

export function isValidVaultKeyName(keyName: string): boolean {
	return typeof keyName === "string" && VAULT_KEY_NAME_RE.test(keyName);
}

function assertValidKeyName(keyName: string): void {
	if (!isValidVaultKeyName(keyName)) {
		throw new Error(
			`Invalid secret key name "${String(keyName)}". Expected env-safe uppercase identifier matching ${VAULT_KEY_NAME_RE.source}.`,
		);
	}
}

/**
 * Produces a non-sensitive masked preview (e.g. `sk-...89ab` or `••••`) safe for UI & LLM metadata.
 * Never reveals characters for short secrets.
 */
export function computeSecretMaskedHint(plaintext: string): string {
	const trimmed = plaintext.trim();
	if (trimmed.length < 12) return "••••";
	const tail = trimmed.slice(-4);
	const prefixMatch = /^([a-zA-Z]{2,4}[-_])/.exec(trimmed);
	if (prefixMatch && trimmed.length >= 14) {
		return `${prefixMatch[1]}...${tail}`;
	}
	return `••••${tail}`;
}

/**
 * Runs `redactBotSecrets` while preserving `[VAULT:KEY_NAME]` placeholders produced by `BotSecretVault.redactSecrets`
 * so pattern-based secret redaction (`api_key=...`, `Bearer ...`, keyword matchers) never corrupts vault placeholders.
 */
export function redactPreservingVaultPlaceholders(text: string): string {
	if (!text) return text;
	const placeholders: string[] = [];
	// Keep sentinel <= 7 chars (base36 supports up to 46,655 placeholders) and bracket-wrapped so
	// KV_SECRET_*(8+), AUTH_HEADER(16+), and keyword matchers never touch it.
	const protectedText = text.replace(VAULT_PLACEHOLDER_RE, match => {
		const token = `[\u0000${placeholders.length.toString(36)}\u0000]`;
		placeholders.push(match);
		return token;
	});
	if (placeholders.length === 0) {
		return redactBotSecrets(text);
	}
	let redacted = redactBotSecrets(protectedText);
	for (let i = 0; i < placeholders.length; i++) {
		redacted = redacted.replaceAll(`[\u0000${i.toString(36)}\u0000]`, placeholders[i]!);
	}
	return redacted;
}

function entryToMeta(entry: VaultStoredEntry): BotVaultSecretMeta {
	return {
		keyName: entry.keyName,
		description: entry.description,
		scope: entry.scope,
		maskedHint: entry.maskedHint,
		createdAt: entry.createdAt,
		updatedAt: entry.updatedAt,
	};
}

async function chmodBestEffort(filePath: string, mode: number): Promise<void> {
	if (process.platform === "win32") return;
	try {
		await fs.chmod(filePath, mode);
	} catch {
		// Filesystem may not support POSIX mode bits.
	}
}

async function writeFileAtomicSecure(filePath: string, data: Buffer | string, mode: number): Promise<void> {
	const dir = path.dirname(filePath);
	await fs.mkdir(dir, { recursive: true });
	await chmodBestEffort(dir, 0o700);
	const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
	try {
		await fs.writeFile(tmpPath, data, { mode });
		await chmodBestEffort(tmpPath, mode);
		await fs.rename(tmpPath, filePath);
		await chmodBestEffort(filePath, mode);
	} catch (err) {
		try {
			await fs.unlink(tmpPath);
		} catch {
			// ignore cleanup error
		}
		throw err;
	}
}

/**
 * Encrypted at-rest secret vault shared between Electron local-bot (`safeStorage` hook)
 * and standalone `bot-host` (automatic AES-256-GCM + `0o600` master key).
 *
 * Security invariants:
 * - Plaintext secret values are NEVER written unencrypted to disk.
 * - `listSecrets()` returns metadata only (`maskedHint`, never plaintext).
 * - `getSecretValues()` is internal-only for runtime subprocess env injection.
 * - `redactSecrets()` replaces every stored secret value (>= 6 chars) with `[VAULT:${keyName}]`.
 */
export class BotSecretVault {
	readonly #vaultDir: string;
	readonly #storePath: string;
	readonly #masterKeyPath: string;
	readonly #encryptBytes?: (buf: Buffer) => Buffer;
	readonly #decryptBytes?: (buf: Buffer) => Buffer;
	#masterKeyCache: Buffer | null = null;
	#queue: Promise<void> = Promise.resolve();

	constructor(vaultDir: string, options?: BotSecretVaultOptions) {
		if (!vaultDir?.trim()) {
			throw new Error("BotSecretVault vaultDir is required.");
		}
		const hasEncrypt = typeof options?.encryptBytes === "function";
		const hasDecrypt = typeof options?.decryptBytes === "function";
		if (hasEncrypt !== hasDecrypt) {
			throw new Error("BotSecretVault requires both encryptBytes and decryptBytes when using custom encryption.");
		}
		this.#vaultDir = path.resolve(vaultDir);
		this.#storePath = path.join(this.#vaultDir, VAULT_STORE_FILENAME);
		this.#masterKeyPath = path.join(this.#vaultDir, VAULT_MASTER_KEY_FILENAME);
		this.#encryptBytes = options?.encryptBytes;
		this.#decryptBytes = options?.decryptBytes;
	}

	get vaultDir(): string {
		return this.#vaultDir;
	}

	get storePath(): string {
		return this.#storePath;
	}

	get masterKeyPath(): string {
		return this.#masterKeyPath;
	}

	async #enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const { promise, resolve, reject } = Promise.withResolvers<T>();
		const run = async (): Promise<void> => {
			try {
				resolve(await fn());
			} catch (err) {
				reject(err);
			}
		};
		this.#queue = this.#queue.then(run, run);
		return promise;
	}

	async #ensureMasterKey(createIfMissing: boolean): Promise<Buffer | null> {
		if (this.#masterKeyCache) return this.#masterKeyCache;
		try {
			const raw = await fs.readFile(this.#masterKeyPath);
			if (raw.length !== AES_KEY_BYTES) {
				throw new Error("Vault master key file is corrupted (unexpected byte length).");
			}
			await chmodBestEffort(this.#masterKeyPath, 0o600);
			this.#masterKeyCache = raw;
			return raw;
		} catch (err) {
			if (!isEnoent(err)) throw err;
			if (!createIfMissing) return null;
		}

		await fs.mkdir(this.#vaultDir, { recursive: true });
		await chmodBestEffort(this.#vaultDir, 0o700);
		const generated = crypto.randomBytes(AES_KEY_BYTES);
		try {
			await fs.writeFile(this.#masterKeyPath, generated, { mode: 0o600, flag: "wx" });
			await chmodBestEffort(this.#masterKeyPath, 0o600);
			this.#masterKeyCache = generated;
			return generated;
		} catch (err) {
			if (!isEexist(err)) throw err;
			const existing = await fs.readFile(this.#masterKeyPath);
			if (existing.length !== AES_KEY_BYTES) {
				throw new Error("Vault master key file is corrupted (unexpected byte length).");
			}
			await chmodBestEffort(this.#masterKeyPath, 0o600);
			this.#masterKeyCache = existing;
			return existing;
		}
	}

	async #readStore(): Promise<VaultStoreFile> {
		let raw: string;
		try {
			raw = await fs.readFile(this.#storePath, "utf8");
		} catch (err) {
			if (isEnoent(err)) {
				return { version: 1, entries: {} };
			}
			throw err;
		}
		if (!raw.trim()) {
			return { version: 1, entries: {} };
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			throw new Error("Vault store file is corrupted (invalid JSON).");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("Vault store file has invalid structure.");
		}
		const record = parsed as { version?: unknown; entries?: unknown };
		if (!record.entries || typeof record.entries !== "object" || Array.isArray(record.entries)) {
			return { version: 1, entries: {} };
		}
		return {
			version: 1,
			entries: { ...(record.entries as Record<string, VaultStoredEntry>) },
		};
	}

	async #writeStore(store: VaultStoreFile): Promise<void> {
		const serialized = `${JSON.stringify(store, null, 2)}\n`;
		await writeFileAtomicSecure(this.#storePath, serialized, 0o600);
	}

	async #encryptPlaintext(
		keyName: string,
		plaintext: string,
	): Promise<{ backend: "custom" | "aes-256-gcm"; ciphertext: string; iv?: string; tag?: string }> {
		const buf = Buffer.from(plaintext, "utf8");
		if (this.#encryptBytes) {
			const encrypted = this.#encryptBytes(buf);
			return {
				backend: "custom",
				ciphertext: Buffer.from(encrypted).toString("base64"),
			};
		}
		const masterKey = await this.#ensureMasterKey(true);
		if (!masterKey) {
			throw new Error("Failed to initialize vault master key.");
		}
		const iv = crypto.randomBytes(AES_IV_BYTES);
		const cipher = crypto.createCipheriv("aes-256-gcm", masterKey, iv);
		cipher.setAAD(Buffer.from(keyName, "utf8"));
		const encrypted = Buffer.concat([cipher.update(buf), cipher.final()]);
		const tag = cipher.getAuthTag();
		return {
			backend: "aes-256-gcm",
			ciphertext: encrypted.toString("base64"),
			iv: iv.toString("base64"),
			tag: tag.toString("base64"),
		};
	}

	async #decryptEntry(entry: VaultStoredEntry): Promise<string> {
		if (entry.backend === "custom") {
			if (!this.#decryptBytes) {
				throw new Error(`Vault secret "${entry.keyName}" requires custom decryptor backend.`);
			}
			const decrypted = this.#decryptBytes(Buffer.from(entry.ciphertext, "base64"));
			return Buffer.from(decrypted).toString("utf8");
		}
		const masterKey = await this.#ensureMasterKey(false);
		if (!masterKey) {
			throw new Error(`Vault master key is missing; cannot decrypt "${entry.keyName}".`);
		}
		if (!entry.iv || !entry.tag) {
			throw new Error(`Vault secret "${entry.keyName}" is missing AES-GCM authentication fields.`);
		}
		const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, Buffer.from(entry.iv, "base64"));
		decipher.setAAD(Buffer.from(entry.keyName, "utf8"));
		decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
		const decrypted = Buffer.concat([decipher.update(Buffer.from(entry.ciphertext, "base64")), decipher.final()]);
		return decrypted.toString("utf8");
	}

	async setSecret(keyName: string, plaintextValue: string, meta?: BotSecretMetaInput): Promise<BotVaultSecretMeta> {
		assertValidKeyName(keyName);
		if (typeof plaintextValue !== "string" || plaintextValue.length === 0) {
			throw new Error(`Secret value for "${keyName}" must be a non-empty string.`);
		}
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			const existing = store.entries[keyName];
			const now = Date.now();
			const encrypted = await this.#encryptPlaintext(keyName, plaintextValue);
			const description =
				meta?.description !== undefined
					? redactBotSecrets(meta.description.replace(/\s+/g, " ").trim()).slice(0, MAX_DESCRIPTION_CHARS)
					: (existing?.description ?? "");
			const scope =
				meta?.scope !== undefined
					? redactBotSecrets(meta.scope.replace(/\s+/g, " ").trim()).slice(0, MAX_SCOPE_CHARS) || "global"
					: (existing?.scope ?? "global");

			const nextEntry: VaultStoredEntry = {
				keyName,
				description,
				scope,
				maskedHint: computeSecretMaskedHint(plaintextValue),
				backend: encrypted.backend,
				ciphertext: encrypted.ciphertext,
				...(encrypted.iv ? { iv: encrypted.iv } : {}),
				...(encrypted.tag ? { tag: encrypted.tag } : {}),
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
			};
			store.entries[keyName] = nextEntry;
			await this.#writeStore(store);
			return entryToMeta(nextEntry);
		});
	}

	async listSecrets(): Promise<BotVaultSecretMeta[]> {
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			return Object.values(store.entries)
				.map(entryToMeta)
				.sort((a, b) => a.keyName.localeCompare(b.keyName));
		});
	}

	async hasSecret(keyName: string): Promise<boolean> {
		if (!isValidVaultKeyName(keyName)) return false;
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			return Object.hasOwn(store.entries, keyName);
		});
	}

	async deleteSecret(keyName: string): Promise<boolean> {
		if (!isValidVaultKeyName(keyName)) return false;
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			if (!Object.hasOwn(store.entries, keyName)) return false;
			delete store.entries[keyName];
			await this.#writeStore(store);
			return true;
		});
	}

	/**
	 * Internal runtime-only accessor for injecting secrets into `BotLab` subprocesses or MCP environments.
	 * NEVER return these values directly to LLM tool outputs or chat transcripts.
	 */
	async getSecretValues(keyNames?: readonly string[]): Promise<Record<string, string>> {
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			const targets = keyNames ? [...new Set(keyNames)] : Object.keys(store.entries);
			const out: Record<string, string> = {};
			for (const keyName of targets) {
				const entry = store.entries[keyName];
				if (!entry) continue;
				try {
					out[keyName] = await this.#decryptEntry(entry);
				} catch {
					throw new Error(`Failed to decrypt vault secret "${keyName}".`);
				}
			}
			return out;
		});
	}

	/**
	 * Replaces any stored secret values (>= 6 chars, plus trimmed/URL-encoded variants)
	 * with `[VAULT:${keyName}]` in script/service stdout, stderr, and logs.
	 */
	async redactSecrets(text: string): Promise<string> {
		if (!text) return text;
		const pairs = await this.#enqueue(async () => {
			const store = await this.#readStore();
			const resolved: Array<{ keyName: string; needle: string }> = [];
			for (const entry of Object.values(store.entries)) {
				let value: string;
				try {
					value = await this.#decryptEntry(entry);
				} catch {
					// Never crash output redaction if one entry uses a different backend.
					continue;
				}
				const candidates = new Set<string>();
				if (value.length >= MIN_REDACT_VALUE_LENGTH) candidates.add(value);
				const trimmed = value.trim();
				if (trimmed.length >= MIN_REDACT_VALUE_LENGTH) candidates.add(trimmed);
				const encoded = encodeURIComponent(trimmed);
				if (encoded !== trimmed && encoded.length >= MIN_REDACT_VALUE_LENGTH) candidates.add(encoded);
				for (const needle of candidates) {
					resolved.push({ keyName: entry.keyName, needle });
				}
			}
			// Replace longest secret first so overlapping substrings cannot leak fragments.
			resolved.sort((a, b) => b.needle.length - a.needle.length);
			return resolved;
		});

		let out = text;
		for (const { keyName, needle } of pairs) {
			if (out.includes(needle)) {
				out = out.replaceAll(needle, `[VAULT:${keyName}]`);
			}
		}
		return out;
	}
}
