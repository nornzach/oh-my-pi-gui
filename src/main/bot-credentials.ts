import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isLocalDockerHostUrl, matchesSavedRemoteHost } from "../shared/bot-host-url";
import type {
	RemoteExposureMode,
	RemoteHostBackend,
	SavedRemoteHost,
	UpdateSavedRemoteHostPatch,
} from "../shared/bot-protocol";
import { VersionedJsonStore } from "../shared/versioned-json-store";

export interface BotHostCredential {
	baseUrl: string;
	token: string;
	name?: string;
	description?: string | null;
	lastPairingCode?: string | null;
	sshHost?: string | null;
	sshPort?: number | null;
	sshUser?: string | null;
	sshIdentityFile?: string | null;
	hostPort?: number | null;
	remoteDir?: string | null;
	publicUrl?: string | null;
	backend?: RemoteHostBackend | null;
	hostVersion?: string | null;
	appVersion?: string | null;
	gitCommit?: string | null;
	exposureMode?: RemoteExposureMode | null;
	saveToSavedHosts?: boolean;
	replaceSavedHostId?: string;
}

function canonicalizeHostUrl(raw: string): string {
	const trimmed = raw.trim().replace(/\/+$/, "");
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return trimmed;
		const defaultPort = parsed.protocol === "https:" ? "443" : "80";
		const port = parsed.port && parsed.port !== defaultPort ? `:${parsed.port}` : "";
		const cleanPath = parsed.pathname.replace(/\/+$/, "");
		return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${port}${cleanPath}`;
	} catch {
		return trimmed;
	}
}

function sanitizeOptionalPort(value: number | "" | null | undefined): number | null | undefined {
	if (value === undefined || value === null) return value;
	if (value === "") return null;
	if (!Number.isInteger(value) || value < 1 || value > 65535) return undefined;
	return value;
}

function sanitizeOptionalShortText(value: string | null | undefined, maxLen = 512): string | null | undefined {
	if (value === undefined || value === null) return value;
	const clean = value.replace(/[\r\n\0]/g, "").trim();
	return clean ? clean.slice(0, maxLen) : null;
}

function sanitizeOptionalHttpUrl(value: string | null | undefined): string | null | undefined {
	if (value === undefined || value === null) return value;
	const trimmed = value.trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return canonicalizeHostUrl(parsed.toString());
	} catch {
		return undefined;
	}
}

export interface StoredBotHostCredential {
	baseUrl: string;
	encryptedToken: string;
	isLocalDocker?: boolean;
	saveToSavedHosts?: boolean;
}

export interface StoredSavedRemoteHost {
	id: string;
	name: string;
	description?: string | null;
	baseUrl: string;
	encryptedToken: string;
	lastPairingCode?: string | null;
	sshHost?: string | null;
	sshPort?: number | null;
	sshUser?: string | null;
	sshIdentityFile?: string | null;
	hostPort?: number | null;
	remoteDir?: string | null;
	publicUrl?: string | null;
	backend?: RemoteHostBackend | null;
	hostVersion?: string | null;
	appVersion?: string | null;
	gitCommit?: string | null;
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

/**
 * Downgrade-safe, atomic `VersionedJsonStore`-backed credential storage (M9):
 * - Migrates legacy unversioned (`electron-store`) JSON files transparently as schemaVersion 0 -> 1.
 * - Preserves primary files untouched if written by a newer schema version (`> 1`) and routes I/O
 *   to `<file>.v1.json` sidecar instead.
 * - Maintains an atomic `0o600` `.last-good` backup for crash recovery.
 */
export function createVersionedBotCredentialStorage(filePath: string): BotHostCredentialStorage {
	const store = new VersionedJsonStore<CredentialSchema>({
		filePath,
		currentVersion: 1,
		mode: 0o600,
		defaultValue: () => ({}),
		migrate: (raw): CredentialSchema => {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
			const rec = raw as Record<string, unknown>;
			const out: CredentialSchema = {};
			if (rec.botHost && typeof rec.botHost === "object" && !Array.isArray(rec.botHost)) {
				out.botHost = rec.botHost as StoredBotHostCredential;
			}
			if (Array.isArray(rec.savedHosts)) {
				out.savedHosts = rec.savedHosts as StoredSavedRemoteHost[];
			}
			return out;
		},
	});

	const readCurrent = (): CredentialSchema => {
		const raw = store.read().value;
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
		return { ...raw };
	};

	function get(key: "botHost"): StoredBotHostCredential | undefined;
	function get(key: "savedHosts"): StoredSavedRemoteHost[] | undefined;
	function get(key: "botHost" | "savedHosts"): StoredBotHostCredential | StoredSavedRemoteHost[] | undefined {
		return readCurrent()[key];
	}

	function set(key: "botHost", value: StoredBotHostCredential): void;
	function set(key: "savedHosts", value: StoredSavedRemoteHost[]): void;
	function set(key: "botHost" | "savedHosts", value: StoredBotHostCredential | StoredSavedRemoteHost[]): void {
		const current = readCurrent();
		if (key === "botHost") {
			current.botHost = value as StoredBotHostCredential;
		} else {
			current.savedHosts = value as StoredSavedRemoteHost[];
		}
		store.write(current);
	}

	function del(key: "botHost"): void;
	function del(key: "savedHosts"): void;
	function del(key: "botHost" | "savedHosts"): void {
		const current = readCurrent();
		if (key === "botHost") {
			delete current.botHost;
		} else {
			delete current.savedHosts;
		}
		store.write(current);
	}

	return { get, set, delete: del };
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
		description: entry.description ?? null,
		baseUrl: entry.baseUrl,
		lastPairingCode: null,
		sshHost: entry.sshHost ?? null,
		sshPort: entry.sshPort ?? null,
		sshUser: entry.sshUser ?? null,
		sshIdentityFile: entry.sshIdentityFile ?? null,
		hostPort: entry.hostPort ?? null,
		remoteDir: entry.remoteDir ?? null,
		publicUrl: entry.publicUrl ?? null,
		backend: entry.backend ?? null,
		hostVersion: entry.hostVersion ?? null,
		appVersion: entry.appVersion ?? null,
		gitCommit: entry.gitCommit ?? null,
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
			const baseUrl = canonicalizeHostUrl(stored.baseUrl);
			const isLocalDocker =
				stored.isLocalDocker === true || stored.saveToSavedHosts === false || isLocalDockerHostUrl(baseUrl);
			return {
				baseUrl,
				token,
				...(isLocalDocker ? { saveToSavedHosts: false } : {}),
			};
		} catch {
			return null;
		}
	}

	write(credential: BotHostCredential): void {
		if (!this.#canEncrypt()) throw new Error("Secure credential storage is unavailable.");
		const normalizedUrl = canonicalizeHostUrl(credential.baseUrl);
		const encryptedToken = this.#encryption.encryptString(credential.token).toString("base64");
		const storedCredential: StoredBotHostCredential =
			credential.saveToSavedHosts === false
				? { baseUrl: normalizedUrl, encryptedToken, isLocalDocker: true, saveToSavedHosts: false }
				: { baseUrl: normalizedUrl, encryptedToken };
		this.#store.set("botHost", storedCredential);

		if (credential.saveToSavedHosts === false) return;

		const now = Date.now();
		const existing = this.#readSavedRaw();
		const replaceIdx = credential.replaceSavedHostId
			? existing.findIndex(item => item.id === credential.replaceSavedHostId)
			: -1;
		const urlIdx = existing.findIndex(item => canonicalizeHostUrl(item.baseUrl) === normalizedUrl);
		const prev = replaceIdx >= 0 ? existing[replaceIdx] : urlIdx >= 0 ? existing[urlIdx] : undefined;
		const safeSshHost = sanitizeOptionalShortText(credential.sshHost, 256);
		const safeSshPort = sanitizeOptionalPort(credential.sshPort);
		const safeSshUser = sanitizeOptionalShortText(credential.sshUser, 128);
		const safeIdentity = sanitizeOptionalShortText(credential.sshIdentityFile, 512);
		const safeHostPort = sanitizeOptionalPort(credential.hostPort);
		const safeRemoteDir = sanitizeOptionalShortText(credential.remoteDir, 256);
		const safePublicUrl = sanitizeOptionalHttpUrl(credential.publicUrl);
		const safeHostVersion = sanitizeOptionalShortText(credential.hostVersion, 64);
		const safeAppVersion = sanitizeOptionalShortText(credential.appVersion, 64);
		const safeGitCommit = sanitizeOptionalShortText(credential.gitCommit, 40);
		const safeDescription = sanitizeOptionalShortText(credential.description, 240);

		const nextEntry: StoredSavedRemoteHost = {
			id: prev?.id ?? randomUUID(),
			name:
				sanitizeOptionalShortText(credential.name, 120) ||
				prev?.name ||
				defaultHostName(normalizedUrl, safeSshHost),
			description: safeDescription !== undefined ? safeDescription : (prev?.description ?? null),
			baseUrl: normalizedUrl,
			encryptedToken,
			// Pairing codes are short-lived one-time secrets and must never be persisted in plaintext.
			lastPairingCode: null,
			sshHost: safeSshHost !== undefined ? safeSshHost : (prev?.sshHost ?? null),
			sshPort: safeSshPort !== undefined ? safeSshPort : (prev?.sshPort ?? null),
			sshUser: safeSshUser !== undefined ? safeSshUser : (prev?.sshUser ?? null),
			sshIdentityFile: safeIdentity !== undefined ? safeIdentity : (prev?.sshIdentityFile ?? null),
			hostPort: safeHostPort !== undefined ? safeHostPort : (prev?.hostPort ?? null),
			remoteDir: safeRemoteDir !== undefined ? safeRemoteDir : (prev?.remoteDir ?? null),
			publicUrl: safePublicUrl !== undefined ? safePublicUrl : (prev?.publicUrl ?? null),
			backend: credential.backend !== undefined ? credential.backend : (prev?.backend ?? null),
			hostVersion: safeHostVersion !== undefined ? safeHostVersion : (prev?.hostVersion ?? null),
			appVersion: safeAppVersion !== undefined ? safeAppVersion : (prev?.appVersion ?? null),
			gitCommit: safeGitCommit !== undefined ? safeGitCommit : (prev?.gitCommit ?? null),
			exposureMode: credential.exposureMode !== undefined ? credential.exposureMode : (prev?.exposureMode ?? null),
			lastConnectedAt: now,
		};
		const nextList = existing.filter(
			item => item.id !== prev?.id && canonicalizeHostUrl(item.baseUrl) !== normalizedUrl,
		);
		nextList.unshift(nextEntry);
		this.#store.set("savedHosts", nextList.slice(0, 30));
	}

	listSavedHosts(): SavedRemoteHost[] {
		const rawSaved = this.#store.get("savedHosts");
		const saved = this.#readSavedRaw();
		if (rawSaved === undefined && saved.length === 0) {
			const legacy = this.#store.get("botHost");
			if (
				legacy &&
				typeof legacy.baseUrl === "string" &&
				typeof legacy.encryptedToken === "string" &&
				legacy.saveToSavedHosts !== false &&
				legacy.isLocalDocker !== true &&
				!isLocalDockerHostUrl(legacy.baseUrl)
			) {
				const normalizedUrl = canonicalizeHostUrl(legacy.baseUrl);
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

	selectSavedHost(id: string, options?: { commit?: boolean }): (BotHostCredential & { host: SavedRemoteHost }) | null {
		if (!this.#canEncrypt()) return null;
		const saved = this.#readSavedRaw();
		const target = saved.find(item => item.id === id);
		if (!target) return null;
		try {
			const token = this.#encryption.decryptString(Buffer.from(target.encryptedToken, "base64"));
			if (!token) return null;
			const shouldCommit = options?.commit !== false;
			if (!shouldCommit) {
				return {
					baseUrl: target.baseUrl,
					token,
					lastPairingCode: null,
					host: toPublicSavedHost(target),
				};
			}
			const now = Date.now();
			const updatedTarget: StoredSavedRemoteHost = { ...target, lastPairingCode: null, lastConnectedAt: now };
			const nextList = [updatedTarget, ...saved.filter(item => item.id !== id)];
			this.#store.set("savedHosts", nextList);
			this.#store.set("botHost", { baseUrl: updatedTarget.baseUrl, encryptedToken: updatedTarget.encryptedToken });
			return {
				baseUrl: updatedTarget.baseUrl,
				token,
				lastPairingCode: null,
				host: toPublicSavedHost(updatedTarget),
			};
		} catch {
			return null;
		}
	}

	updateSavedHost(id: string, patch: UpdateSavedRemoteHostPatch & { token?: string }): SavedRemoteHost[] {
		const saved = this.#readSavedRaw();
		const target = saved.find(item => item.id === id);
		const safeName = sanitizeOptionalShortText(patch.name, 120);
		const safeDescription = sanitizeOptionalShortText(patch.description, 240);
		const safeBaseUrl = sanitizeOptionalHttpUrl(patch.baseUrl);
		const nextBaseUrl = typeof safeBaseUrl === "string" && safeBaseUrl ? safeBaseUrl : undefined;
		const nextEncryptedToken =
			typeof patch.token === "string" && patch.token.trim() && this.#canEncrypt()
				? this.#encryption.encryptString(patch.token.trim()).toString("base64")
				: undefined;
		const safeSshHost = sanitizeOptionalShortText(patch.sshHost, 256);
		const safeSshPort = sanitizeOptionalPort(patch.sshPort);
		const safeSshUser = sanitizeOptionalShortText(patch.sshUser, 128);
		const safeIdentity = sanitizeOptionalShortText(patch.sshIdentityFile, 512);
		const safeHostPort = sanitizeOptionalPort(patch.hostPort);
		const safeRemoteDir = sanitizeOptionalShortText(patch.remoteDir, 256);
		const safePublicUrl = sanitizeOptionalHttpUrl(patch.publicUrl);
		const safeHostVersion = sanitizeOptionalShortText(patch.hostVersion, 64);
		const safeAppVersion = sanitizeOptionalShortText(patch.appVersion, 64);
		const safeGitCommit = sanitizeOptionalShortText(patch.gitCommit, 40);

		const next = saved.map(entry => {
			if (entry.id !== id) return entry;
			return {
				...entry,
				...(safeName ? { name: safeName } : {}),
				...(safeDescription !== undefined ? { description: safeDescription } : {}),
				...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
				...(nextEncryptedToken ? { encryptedToken: nextEncryptedToken } : {}),
				...(safeSshHost !== undefined ? { sshHost: safeSshHost } : {}),
				...(safeSshPort !== undefined ? { sshPort: safeSshPort } : {}),
				...(safeSshUser !== undefined ? { sshUser: safeSshUser } : {}),
				...(safeIdentity !== undefined ? { sshIdentityFile: safeIdentity } : {}),
				...(safeHostPort !== undefined ? { hostPort: safeHostPort } : {}),
				...(safeRemoteDir !== undefined ? { remoteDir: safeRemoteDir } : {}),
				...(safePublicUrl !== undefined ? { publicUrl: safePublicUrl } : {}),
				...(patch.backend !== undefined ? { backend: patch.backend } : {}),
				...(safeHostVersion !== undefined ? { hostVersion: safeHostVersion } : {}),
				...(safeAppVersion !== undefined ? { appVersion: safeAppVersion } : {}),
				...(safeGitCommit !== undefined ? { gitCommit: safeGitCommit } : {}),
				...(patch.exposureMode !== undefined ? { exposureMode: patch.exposureMode } : {}),
			};
		});
		this.#store.set("savedHosts", next);
		if (target && (nextBaseUrl || nextEncryptedToken)) {
			const active = this.#store.get("botHost");
			if (active && canonicalizeHostUrl(active.baseUrl) === canonicalizeHostUrl(target.baseUrl)) {
				this.#store.set("botHost", {
					...active,
					...(nextBaseUrl ? { baseUrl: nextBaseUrl } : {}),
					...(nextEncryptedToken ? { encryptedToken: nextEncryptedToken } : {}),
				});
			}
		}
		return [...next]
			.sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)
			.map(entry => toPublicSavedHost(entry, !this.#canDecryptToken(entry.encryptedToken)));
	}

	removeSavedHost(id: string): SavedRemoteHost[] {
		const saved = this.#readSavedRaw();
		const target = saved.find(item => item.id === id);
		const next = saved.filter(item => item.id !== id);
		this.#store.set("savedHosts", next);
		const active = this.#store.get("botHost");
		if (target && active && matchesSavedRemoteHost(target, active.baseUrl)) {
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
			// Fail closed instead of silently overwriting a corrupt key file.
			throw new Error(`Corrupt bot host encryption key file (${raw.length} bytes).`);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		const dir = path.dirname(keyFilePath);
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const fresh = randomBytes(FILE_ENC_KEY_BYTES);
		try {
			fs.writeFileSync(keyFilePath, fresh, { mode: 0o600, flag: "wx" });
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") {
				const existing = fs.readFileSync(keyFilePath);
				if (existing.length === FILE_ENC_KEY_BYTES) {
					cachedKey = existing;
					return existing;
				}
				throw new Error(`Corrupt bot host encryption key file (${existing.length} bytes).`);
			}
			throw err;
		}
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
