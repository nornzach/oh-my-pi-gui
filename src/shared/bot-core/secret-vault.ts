import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { BotSecretMetaInput, BotVaultSecretKind, BotVaultSecretMeta } from "../bot-protocol";
import {
	generateTotpCode,
	normalizeVaultOrigin,
	originMatchesAllowedOrigins,
	type VaultCredentialProvider,
} from "./browser-secret-bubble";
import { redactBotSecrets } from "./secrets";

export type { BotSecretMetaInput } from "../bot-protocol";
export type { VaultCredentialProvider } from "./browser-secret-bubble";

export const VAULT_KEY_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const VAULT_PROVIDER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const EXTERNAL_VAULT_KEY_PREFIX = "provider:";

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

export interface VaultOriginLoginSummary {
	keyName: string;
	description: string;
	username: string | null;
	kind: BotVaultSecretKind;
	allowedOrigins: string[];
	hasTotp: boolean;
	providerId?: string;
	providerLabel?: string;
}

export function formatExternalVaultKeyName(providerId: string, itemId: string): string {
	return `${EXTERNAL_VAULT_KEY_PREFIX}${providerId}:${itemId}`;
}

export function parseExternalVaultKeyName(keyName: string): { providerId: string; itemId: string } | null {
	if (typeof keyName !== "string" || !keyName.startsWith(EXTERNAL_VAULT_KEY_PREFIX)) return null;
	const rest = keyName.slice(EXTERNAL_VAULT_KEY_PREFIX.length);
	const sep = rest.indexOf(":");
	if (sep <= 0 || sep >= rest.length - 1) return null;
	const providerId = rest.slice(0, sep);
	const itemId = rest.slice(sep + 1);
	if (!VAULT_PROVIDER_ID_RE.test(providerId) || !itemId.trim() || itemId.includes("\0")) return null;
	return { providerId, itemId };
}

interface VaultStoredEntry {
	keyName: string;
	description: string;
	scope: string;
	kind?: BotVaultSecretKind;
	username?: string | null;
	allowedOrigins?: string[];
	maskedHint: string;
	backend: "custom" | "aes-256-gcm";
	ciphertext: string;
	iv?: string;
	tag?: string;
	totpBackend?: "custom" | "aes-256-gcm";
	totpCiphertext?: string;
	totpIv?: string;
	totpTag?: string;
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

/**
 * Returns true when a stored vault secret `scope` is accessible to `botId`:
 * - Omitted/empty `botId` skips bot filtering (host-wide/admin access).
 * - `"global"`, `""`, or `"*"` is accessible to every bot.
 * - Otherwise requires exact match with `botId` or `"bot:<botId>"`.
 */
export function isVaultScopePermittedForBot(scope: string | undefined, botId?: string | null): boolean {
	const cleanBotId = typeof botId === "string" ? botId.trim() : "";
	if (!cleanBotId) return true;
	const cleanScope = (scope ?? "").trim();
	if (!cleanScope || cleanScope.toLowerCase() === "global" || cleanScope === "*") return true;
	if (cleanScope === cleanBotId) return true;
	if (cleanScope.toLowerCase().startsWith("bot:")) {
		return cleanScope.slice(4).trim() === cleanBotId;
	}
	return false;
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

function sanitizeAllowedOrigins(raw: readonly string[] | undefined): string[] | undefined {
	if (!raw) return undefined;
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const norm = normalizeVaultOrigin(item);
		if (norm && !out.includes(norm)) out.push(norm);
	}
	return out;
}

function entryToMeta(entry: VaultStoredEntry): BotVaultSecretMeta {
	return {
		keyName: entry.keyName,
		description: entry.description,
		scope: entry.scope,
		...(entry.kind ? { kind: entry.kind } : {}),
		...(entry.username !== undefined ? { username: entry.username } : {}),
		...(entry.allowedOrigins && entry.allowedOrigins.length > 0 ? { allowedOrigins: [...entry.allowedOrigins] } : {}),
		...(entry.totpCiphertext ? { hasTotp: true } : {}),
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
	readonly #providers = new Map<string, VaultCredentialProvider>();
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

	/**
	 * Registers an optional read-only external `VaultCredentialProvider` (e.g. 1Password `op` / Bitwarden `bw`)
	 * queried alongside local encrypted entries in `listLoginsForOrigin` and `resolveSecretForOrigin`.
	 * Returns an idempotent unregister callback.
	 */
	registerProvider(provider: VaultCredentialProvider): () => void {
		const providerId = typeof provider?.id === "string" ? provider.id.trim() : "";
		if (!VAULT_PROVIDER_ID_RE.test(providerId)) {
			throw new Error(
				`Invalid VaultCredentialProvider id "${String(provider?.id)}". Expected 1-64 chars matching ${VAULT_PROVIDER_ID_RE.source}.`,
			);
		}
		this.#providers.set(providerId, provider);
		return () => {
			if (this.#providers.get(providerId) === provider) {
				this.#providers.delete(providerId);
			}
		};
	}

	listProviders(): Array<{ id: string; label: string }> {
		return [...this.#providers.entries()]
			.map(([id, provider]) => ({ id, label: provider.label }))
			.sort((a, b) => a.id.localeCompare(b.id));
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

	async #decryptTotpSeed(entry: VaultStoredEntry): Promise<string | null> {
		if (!entry.totpCiphertext) return null;
		const totpEntry: VaultStoredEntry = {
			...entry,
			keyName: `${entry.keyName}::TOTP`,
			backend: entry.totpBackend ?? entry.backend,
			ciphertext: entry.totpCiphertext,
			iv: entry.totpIv,
			tag: entry.totpTag,
		};
		return this.#decryptEntry(totpEntry);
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
			const kind = meta?.kind ?? existing?.kind;
			const username =
				meta?.username !== undefined
					? meta.username
						? meta.username
								.replace(/[\r\n\0]/g, "")
								.trim()
								.slice(0, 160) || null
						: null
					: existing?.username;
			const allowedOrigins =
				meta?.allowedOrigins !== undefined ? sanitizeAllowedOrigins(meta.allowedOrigins) : existing?.allowedOrigins;
			let totpEncrypted: {
				backend: "custom" | "aes-256-gcm";
				ciphertext: string;
				iv?: string;
				tag?: string;
			} | null = null;
			if (meta?.totpSecret !== undefined) {
				if (meta.totpSecret?.trim()) {
					totpEncrypted = await this.#encryptPlaintext(`${keyName}::TOTP`, meta.totpSecret.trim());
				}
			} else if (existing?.totpCiphertext) {
				const prevTotpBackend = existing.totpBackend ?? existing.backend;
				if (prevTotpBackend !== encrypted.backend) {
					// Re-encrypt existing TOTP seed under the active backend when switching encryption backends.
					try {
						const existingSeed = await this.#decryptTotpSeed(existing);
						if (existingSeed) {
							totpEncrypted = await this.#encryptPlaintext(`${keyName}::TOTP`, existingSeed);
						}
					} catch {
						// Preserve original backend metadata so decryption never misinterprets ciphertext format.
						totpEncrypted = {
							backend: prevTotpBackend,
							ciphertext: existing.totpCiphertext,
							...(existing.totpIv ? { iv: existing.totpIv } : {}),
							...(existing.totpTag ? { tag: existing.totpTag } : {}),
						};
					}
				} else {
					totpEncrypted = {
						backend: prevTotpBackend,
						ciphertext: existing.totpCiphertext,
						...(existing.totpIv ? { iv: existing.totpIv } : {}),
						...(existing.totpTag ? { tag: existing.totpTag } : {}),
					};
				}
			}

			const nextEntry: VaultStoredEntry = {
				keyName,
				description,
				scope,
				...(kind ? { kind } : {}),
				...(username !== undefined ? { username } : {}),
				...(allowedOrigins && allowedOrigins.length > 0 ? { allowedOrigins } : {}),
				maskedHint: computeSecretMaskedHint(plaintextValue),
				backend: encrypted.backend,
				ciphertext: encrypted.ciphertext,
				...(encrypted.iv ? { iv: encrypted.iv } : {}),
				...(encrypted.tag ? { tag: encrypted.tag } : {}),
				...(totpEncrypted
					? {
							totpBackend: totpEncrypted.backend,
							totpCiphertext: totpEncrypted.ciphertext,
							...(totpEncrypted.iv ? { totpIv: totpEncrypted.iv } : {}),
							...(totpEncrypted.tag ? { totpTag: totpEncrypted.tag } : {}),
						}
					: {}),
				createdAt: existing?.createdAt ?? now,
				updatedAt: now,
			};
			store.entries[keyName] = nextEntry;
			await this.#writeStore(store);
			return entryToMeta(nextEntry);
		});
	}

	/**
	 * Updates metadata (description/label, scope, kind, username, allowedOrigins, and/or TOTP seed)
	 * on an existing vault entry without requiring the caller to re-enter the plaintext password.
	 */
	async updateSecretMeta(keyName: string, meta: BotSecretMetaInput): Promise<BotVaultSecretMeta> {
		assertValidKeyName(keyName);
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			const existing = store.entries[keyName];
			if (!existing) {
				throw new Error(`Vault secret "${keyName}" not found.`);
			}
			const now = Date.now();
			const description =
				meta.description !== undefined
					? redactBotSecrets(meta.description.replace(/\s+/g, " ").trim()).slice(0, MAX_DESCRIPTION_CHARS)
					: existing.description;
			const scope =
				meta.scope !== undefined
					? redactBotSecrets(meta.scope.replace(/\s+/g, " ").trim()).slice(0, MAX_SCOPE_CHARS) || "global"
					: existing.scope;
			const kind = meta.kind !== undefined ? meta.kind : existing.kind;
			const username =
				meta.username !== undefined
					? meta.username
						? meta.username
								.replace(/[\r\n\0]/g, "")
								.trim()
								.slice(0, 160) || null
						: null
					: existing.username;
			const allowedOrigins =
				meta.allowedOrigins !== undefined ? sanitizeAllowedOrigins(meta.allowedOrigins) : existing.allowedOrigins;

			let totpEncrypted: {
				backend: "custom" | "aes-256-gcm";
				ciphertext: string;
				iv?: string;
				tag?: string;
			} | null = null;
			if (meta.totpSecret !== undefined) {
				if (meta.totpSecret?.trim()) {
					totpEncrypted = await this.#encryptPlaintext(`${keyName}::TOTP`, meta.totpSecret.trim());
				}
			} else if (existing.totpCiphertext) {
				totpEncrypted = {
					backend: existing.totpBackend ?? existing.backend,
					ciphertext: existing.totpCiphertext,
					...(existing.totpIv ? { iv: existing.totpIv } : {}),
					...(existing.totpTag ? { tag: existing.totpTag } : {}),
				};
			}

			const nextEntry: VaultStoredEntry = {
				keyName,
				description,
				scope,
				...(kind ? { kind } : {}),
				...(username !== undefined ? { username } : {}),
				...(allowedOrigins && allowedOrigins.length > 0 ? { allowedOrigins } : {}),
				maskedHint: existing.maskedHint,
				backend: existing.backend,
				ciphertext: existing.ciphertext,
				...(existing.iv ? { iv: existing.iv } : {}),
				...(existing.tag ? { tag: existing.tag } : {}),
				...(totpEncrypted
					? {
							totpBackend: totpEncrypted.backend,
							totpCiphertext: totpEncrypted.ciphertext,
							...(totpEncrypted.iv ? { totpIv: totpEncrypted.iv } : {}),
							...(totpEncrypted.tag ? { totpTag: totpEncrypted.tag } : {}),
						}
					: {}),
				createdAt: existing.createdAt,
				updatedAt: now,
			};
			store.entries[keyName] = nextEntry;
			await this.#writeStore(store);
			return entryToMeta(nextEntry);
		});
	}

	async listSecrets(options?: { botId?: string }): Promise<BotVaultSecretMeta[]> {
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			return Object.values(store.entries)
				.filter(entry => isVaultScopePermittedForBot(entry.scope, options?.botId))
				.map(entryToMeta)
				.sort((a, b) => a.keyName.localeCompare(b.keyName));
		});
	}

	/**
	 * Opaque origin-filtered login discovery (M11): returns ONLY `{ keyName, description, username,
	 * kind, allowedOrigins, hasTotp }` matching `origin` via eTLD+1/exact verification, merging local
	 * encrypted vault entries with any registered available read-only external `VaultCredentialProvider`s.
	 * NEVER exposes passwords or TOTP seeds!
	 */
	async listLoginsForOrigin(origin: string, options?: { botId?: string }): Promise<VaultOriginLoginSummary[]> {
		const normalizedOrigin = normalizeVaultOrigin(origin);
		if (!normalizedOrigin) return [];

		const localEntries = await this.#enqueue(async () => {
			const store = await this.#readStore();
			const out: VaultOriginLoginSummary[] = [];
			for (const entry of Object.values(store.entries)) {
				if (!isVaultScopePermittedForBot(entry.scope, options?.botId)) continue;
				if (!entry.allowedOrigins || entry.allowedOrigins.length === 0) continue;
				if (!originMatchesAllowedOrigins(normalizedOrigin, entry.allowedOrigins)) continue;
				out.push({
					keyName: entry.keyName,
					description: entry.description,
					username: entry.username ?? null,
					kind: entry.kind ?? "login",
					allowedOrigins: [...entry.allowedOrigins],
					hasTotp: Boolean(entry.totpCiphertext || entry.kind === "totp"),
				});
			}
			return out;
		});

		const merged: VaultOriginLoginSummary[] = [...localEntries];
		for (const [providerId, provider] of this.#providers.entries()) {
			try {
				if (!(await provider.isAvailable())) continue;
				const items = await provider.listLoginsForOrigin(normalizedOrigin);
				if (!Array.isArray(items)) continue;
				for (const item of items) {
					if (!item || typeof item.id !== "string" || !item.id.trim() || item.id.includes("\0")) continue;
					const allowedOrigins = sanitizeAllowedOrigins(item.allowedOrigins) ?? [];
					if (allowedOrigins.length === 0) continue;
					if (!originMatchesAllowedOrigins(normalizedOrigin, allowedOrigins)) continue;
					const description = redactBotSecrets(
						(typeof item.label === "string" ? item.label : "").replace(/\s+/g, " ").trim(),
					).slice(0, MAX_DESCRIPTION_CHARS);
					merged.push({
						keyName: formatExternalVaultKeyName(providerId, item.id),
						description,
						username: typeof item.username === "string" && item.username.trim() ? item.username.trim() : null,
						kind: "login",
						allowedOrigins,
						hasTotp: Boolean(item.hasTotp),
						providerId,
						providerLabel: provider.label,
					});
				}
			} catch {
				// External provider failure must never break local encrypted vault discovery or other providers.
			}
		}

		return merged.sort((a, b) => a.keyName.localeCompare(b.keyName));
	}

	/**
	 * Host-side-only origin-verified secret resolver for `browser_fill_secret` (M11).
	 * Refuses decryption unless `currentOrigin` strictly matches `allowedOrigins` (for both local
	 * encrypted entries and registered external `VaultCredentialProvider` entries).
	 */
	async resolveLoginSecretForOrigin(
		keyName: string,
		currentOrigin: string,
		field: "password" | "totp" | "username" = "password",
		options?: { botId?: string },
	): Promise<{ value: string; origin: string; keyName: string }> {
		const normalizedOrigin = normalizeVaultOrigin(currentOrigin);
		if (!normalizedOrigin) {
			throw new Error(`Invalid or insecure page origin for secret injection: "${currentOrigin}".`);
		}

		const externalRef = parseExternalVaultKeyName(keyName);
		if (externalRef) {
			const provider = this.#providers.get(externalRef.providerId);
			if (!provider) {
				throw new Error(`Vault credential provider "${externalRef.providerId}" is not registered.`);
			}
			if (!(await provider.isAvailable())) {
				throw new Error(`Vault credential provider "${externalRef.providerId}" is currently unavailable.`);
			}
			const providerLogins = await provider.listLoginsForOrigin(normalizedOrigin);
			const matched = Array.isArray(providerLogins)
				? providerLogins.find(item => item && item.id === externalRef.itemId)
				: undefined;
			const allowedOrigins = matched ? (sanitizeAllowedOrigins(matched.allowedOrigins) ?? []) : [];
			if (!matched || !originMatchesAllowedOrigins(normalizedOrigin, allowedOrigins)) {
				throw new Error(
					`Origin "${normalizedOrigin}" is not permitted for vault secret "${keyName}". Refusing secret injection.`,
				);
			}
			const value = await provider.resolveSecret(externalRef.itemId, normalizedOrigin, field);
			if (typeof value !== "string" || value.length === 0) {
				throw new Error(
					`Vault credential provider "${externalRef.providerId}" returned an empty secret for "${externalRef.itemId}".`,
				);
			}
			return { value, origin: normalizedOrigin, keyName };
		}

		assertValidKeyName(keyName);
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			const entry = store.entries[keyName];
			if (!entry) {
				throw new Error(`Vault secret "${keyName}" not found.`);
			}
			if (!isVaultScopePermittedForBot(entry.scope, options?.botId)) {
				throw new Error(
					`Vault secret "${keyName}" is not permitted for bot "${options?.botId}" (scope "${entry.scope}").`,
				);
			}
			if (!originMatchesAllowedOrigins(normalizedOrigin, entry.allowedOrigins)) {
				throw new Error(
					`Origin "${normalizedOrigin}" is not permitted for vault secret "${keyName}". Refusing secret injection.`,
				);
			}
			if (field === "username") {
				if (!entry.username) {
					throw new Error(`Vault secret "${keyName}" has no username configured.`);
				}
				return { value: entry.username, origin: normalizedOrigin, keyName };
			}
			if (field === "totp") {
				if (entry.totpCiphertext) {
					const seed = await this.#decryptTotpSeed(entry);
					if (!seed) {
						throw new Error(`Vault secret "${keyName}" does not have a TOTP seed configured.`);
					}
					return { value: generateTotpCode(seed), origin: normalizedOrigin, keyName };
				}
				if (entry.kind === "totp") {
					const seed = await this.#decryptEntry(entry);
					return { value: generateTotpCode(seed), origin: normalizedOrigin, keyName };
				}
				throw new Error(`Vault secret "${keyName}" does not have a TOTP seed configured.`);
			}
			const value = await this.#decryptEntry(entry);
			return { value, origin: normalizedOrigin, keyName };
		});
	}

	/** Alias of `resolveLoginSecretForOrigin` supporting both local vault keys and external provider keys. */
	resolveSecretForOrigin(
		keyName: string,
		currentOrigin: string,
		field: "password" | "totp" | "username" = "password",
		options?: { botId?: string },
	): Promise<{ value: string; origin: string; keyName: string }> {
		return this.resolveLoginSecretForOrigin(keyName, currentOrigin, field, options);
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
	async getSecretValues(keyNames?: readonly string[], options?: { botId?: string }): Promise<Record<string, string>> {
		return this.#enqueue(async () => {
			const store = await this.#readStore();
			const targets = keyNames ? [...new Set(keyNames)] : Object.keys(store.entries);
			const out: Record<string, string> = {};
			for (const keyName of targets) {
				const entry = store.entries[keyName];
				if (!entry) continue;
				if (!isVaultScopePermittedForBot(entry.scope, options?.botId)) continue;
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
	 * Replaces any stored secret values (including decrypted TOTP seeds, trimmed, `%20` URL-encoded,
	 * and `+` form-encoded variants >= 6 chars) with `[VAULT:${keyName}]` in script/service stdout, stderr, and logs.
	 */
	async redactSecrets(text: string): Promise<string> {
		if (!text) return text;
		const pairs = await this.#enqueue(async () => {
			const store = await this.#readStore();
			const resolved: Array<{ keyName: string; needle: string }> = [];
			const addVariants = (keyName: string, value: string, compactBase32 = false): void => {
				const candidates = new Set<string>();
				const register = (v: string): void => {
					if (v.length >= MIN_REDACT_VALUE_LENGTH) candidates.add(v);
				};
				register(value);
				const trimmed = value.trim();
				register(trimmed);
				const encoded = encodeURIComponent(trimmed);
				if (encoded !== trimmed) register(encoded);
				if (trimmed.includes(" ")) {
					const formEncoded = encoded.replaceAll("%20", "+");
					if (formEncoded !== trimmed && formEncoded !== encoded) register(formEncoded);
				}
				if (value !== trimmed) {
					const rawEncoded = encodeURIComponent(value);
					if (rawEncoded !== value) register(rawEncoded);
					if (value.includes(" ")) {
						const rawFormEncoded = rawEncoded.replaceAll("%20", "+");
						if (rawFormEncoded !== value && rawFormEncoded !== rawEncoded) register(rawFormEncoded);
					}
				}
				if (compactBase32) {
					const compact = trimmed.replace(/\s+/g, "");
					if (compact !== trimmed) register(compact);
				}
				for (const needle of candidates) {
					resolved.push({ keyName, needle });
				}
			};
			for (const entry of Object.values(store.entries)) {
				try {
					const value = await this.#decryptEntry(entry);
					addVariants(entry.keyName, value, entry.kind === "totp");
				} catch {
					// Never crash output redaction if one entry uses a different backend.
				}
				if (entry.totpCiphertext) {
					try {
						const totpSeed = await this.#decryptTotpSeed(entry);
						if (totpSeed) addVariants(entry.keyName, totpSeed, true);
					} catch {
						// Never crash output redaction if TOTP decryption fails for a single entry.
					}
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
