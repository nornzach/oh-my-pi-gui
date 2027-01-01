import * as childProcess from "node:child_process";
import type {
	BotExternalVaultProviderConfig,
	BotExternalVaultProviderId,
	BotExternalVaultProviderStatus,
} from "../bot-protocol";
import {
	normalizeVaultOrigin,
	originMatchesAllowedOrigins,
	type VaultCredentialProvider,
} from "./browser-secret-bubble";
import { registerDynamicSecret } from "./secrets";

export const EXTERNAL_VAULT_PROVIDER_IDS: readonly BotExternalVaultProviderId[] = ["1password", "bitwarden"];

const DEFAULT_STATUS_TIMEOUT_MS = 3_000;
const DEFAULT_CLI_TIMEOUT_MS = 5_000;
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

// Strict identifiers — never start with `-` so CLI flag injection is impossible.
const OP_ITEM_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const OP_VAULT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9 ._/-]{0,127}$/;
const BW_ITEM_ID_RE = /^[0-9a-fA-F][0-9a-fA-F-]{7,63}$/;
const INVALID_BINARY_PATH_RE = /[\0\r\n]/;

export interface ExternalVaultExecResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	errorCode?: string;
}

export type ExternalVaultExecFile = (
	file: string,
	args: readonly string[],
	options: {
		timeoutMs: number;
		maxBufferBytes: number;
		env: Record<string, string | undefined>;
	},
) => Promise<ExternalVaultExecResult>;

export interface ExternalVaultCliOptions {
	execFile?: ExternalVaultExecFile;
	now?: () => number;
	statusTimeoutMs?: number;
	cliTimeoutMs?: number;
	cacheTtlMs?: number;
	baseEnv?: Record<string, string | undefined>;
}

export interface ExternalVaultProviderProbeResult {
	available: boolean;
	installed: boolean;
	authenticated: boolean;
	detail: string;
	error: string | null;
}

export interface ExternalVaultLoginMetadata {
	id: string;
	label: string;
	username: string | null;
	allowedOrigins: string[];
	hasTotp: boolean;
}

export interface OnePasswordCliProviderConfig {
	binaryPath?: string | null;
	vault?: string | null;
	serviceAccountToken?: string | null;
	timeoutMs?: number;
}

export interface BitwardenCliProviderConfig {
	binaryPath?: string | null;
	sessionToken?: string | null;
	timeoutMs?: number;
}

export interface ExternalVaultProviderRuntimeConfig {
	binaryPath?: string | null;
	vault?: string | null;
	serviceAccountToken?: string | null;
	sessionToken?: string | null;
	timeoutMs?: number;
}

function defaultExecFile(
	file: string,
	args: readonly string[],
	options: {
		timeoutMs: number;
		maxBufferBytes: number;
		env: Record<string, string | undefined>;
	},
): Promise<ExternalVaultExecResult> {
	const { promise, resolve } = Promise.withResolvers<ExternalVaultExecResult>();
	childProcess.execFile(
		file,
		[...args],
		{
			windowsHide: true,
			timeout: options.timeoutMs,
			maxBuffer: options.maxBufferBytes,
			env: options.env,
		},
		(error, stdout, stderr) => {
			if (!error) {
				resolve({
					stdout: String(stdout ?? ""),
					stderr: String(stderr ?? ""),
					exitCode: 0,
				});
				return;
			}
			const errRecord = error as { code?: unknown };
			const errorCode = typeof errRecord.code === "string" ? errRecord.code : undefined;
			const exitCode = typeof errRecord.code === "number" ? errRecord.code : 1;
			resolve({
				stdout: String(stdout ?? ""),
				stderr: String(stderr ?? error.message ?? ""),
				exitCode,
				...(errorCode ? { errorCode } : {}),
			});
		},
	);
	return promise;
}

function sanitizeBinaryPath(raw: string | null | undefined, fallback: string): string {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed) return fallback;
	if (INVALID_BINARY_PATH_RE.test(trimmed) || trimmed.startsWith("-")) {
		throw new Error(`Invalid CLI binary path "${trimmed}".`);
	}
	return trimmed;
}

function sanitizeOpVaultName(raw: string | null | undefined): string | undefined {
	const trimmed = typeof raw === "string" ? raw.trim() : "";
	if (!trimmed) return undefined;
	if (!OP_VAULT_NAME_RE.test(trimmed)) {
		throw new Error(`Invalid 1Password vault name "${trimmed}".`);
	}
	return trimmed;
}

function parseJsonSafe(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function extractOpFieldValue(rawJson: string): string | null {
	const parsed = parseJsonSafe(rawJson);
	if (!parsed) return null;
	if (Array.isArray(parsed)) {
		for (const item of parsed) {
			if (item && typeof item === "object" && typeof (item as { value?: unknown }).value === "string") {
				const value = (item as { value: string }).value;
				if (value.length > 0) return value;
			}
		}
		return null;
	}
	if (typeof parsed === "object" && typeof (parsed as { value?: unknown }).value === "string") {
		const value = (parsed as { value: string }).value;
		return value.length > 0 ? value : null;
	}
	return null;
}

/**
 * Read-only 1Password CLI (`op`) VaultCredentialProvider.
 *
 * Security invariants:
 * - Invokes `op` directly via `execFile` (NEVER shell-interpolated).
 * - Strictly validates `itemId` (`OP_ITEM_ID_RE`) and `vault` (`OP_VAULT_NAME_RE`) to block flag injection.
 * - Passes `OP_SERVICE_ACCOUNT_TOKEN` strictly via subprocess `env` (never argv).
 * - Caches ONLY non-secret metadata for 30s; passwords and TOTP codes are resolved JIT on demand
 *   and ONLY after confirming the item matches `currentOrigin`.
 * - NEVER combines `--otp` with `--fields` (1Password CLI rejects mixed flags).
 */
export class OnePasswordCliProvider implements VaultCredentialProvider {
	readonly id: BotExternalVaultProviderId = "1password";
	readonly label = "1Password CLI (op)";

	readonly #binaryPath: string;
	readonly #vault?: string;
	readonly #serviceAccountToken?: string;
	readonly #execFile: ExternalVaultExecFile;
	readonly #now: () => number;
	readonly #statusTimeoutMs: number;
	readonly #cliTimeoutMs: number;
	readonly #cacheTtlMs: number;
	readonly #baseEnv?: Record<string, string | undefined>;

	#statusCache: { expiresAt: number; result: ExternalVaultProviderProbeResult } | null = null;
	#metadataCache: { expiresAt: number; items: ExternalVaultLoginMetadata[] } | null = null;

	constructor(config?: OnePasswordCliProviderConfig, options?: ExternalVaultCliOptions) {
		this.#binaryPath = sanitizeBinaryPath(config?.binaryPath, "op");
		this.#vault = sanitizeOpVaultName(config?.vault);
		this.#serviceAccountToken = config?.serviceAccountToken?.trim() || undefined;
		this.#execFile = options?.execFile ?? defaultExecFile;
		this.#now = options?.now ?? Date.now;
		const resolvedCliTimeout = config?.timeoutMs ?? options?.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
		this.#statusTimeoutMs = Math.max(
			500,
			options?.statusTimeoutMs ?? Math.min(resolvedCliTimeout, DEFAULT_STATUS_TIMEOUT_MS),
		);
		this.#cliTimeoutMs = Math.max(500, resolvedCliTimeout);
		this.#cacheTtlMs = Math.max(0, options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
		this.#baseEnv = options?.baseEnv;
	}

	clearCache(): void {
		this.#statusCache = null;
		this.#metadataCache = null;
	}

	#buildEnv(): Record<string, string | undefined> {
		const env: Record<string, string | undefined> = {
			...(this.#baseEnv ?? process.env),
		};
		if (this.#serviceAccountToken) {
			env.OP_SERVICE_ACCOUNT_TOKEN = this.#serviceAccountToken;
		}
		return env;
	}

	#vaultArgs(): string[] {
		return this.#vault ? ["--vault", this.#vault] : [];
	}

	async probeStatus(forceRefresh = false): Promise<ExternalVaultProviderProbeResult> {
		const now = this.#now();
		if (!forceRefresh && this.#statusCache && now < this.#statusCache.expiresAt) {
			return this.#statusCache.result;
		}

		const res = await this.#execFile(this.#binaryPath, ["whoami", "--format=json"], {
			timeoutMs: this.#statusTimeoutMs,
			maxBufferBytes: 256 * 1024,
			env: this.#buildEnv(),
		});

		let result: ExternalVaultProviderProbeResult;
		if (res.exitCode === 0) {
			const parsed = parseJsonSafe(res.stdout) as { email?: unknown; url?: unknown } | null;
			const email = typeof parsed?.email === "string" && parsed.email.trim() ? parsed.email.trim() : null;
			result = {
				available: true,
				installed: true,
				authenticated: true,
				detail: email ? `Connected (${email})` : "Connected",
				error: null,
			};
		} else if (res.errorCode === "ENOENT") {
			const msg = "1Password CLI (op) not found in PATH";
			result = {
				available: false,
				installed: false,
				authenticated: false,
				detail: msg,
				error: msg,
			};
		} else {
			const msg = "1Password CLI is locked or not signed in";
			result = {
				available: false,
				installed: true,
				authenticated: false,
				detail: msg,
				error: msg,
			};
		}

		this.#statusCache = { expiresAt: now + this.#cacheTtlMs, result };
		return result;
	}

	async isAvailable(): Promise<boolean> {
		const status = await this.probeStatus();
		return status.available;
	}

	async #listAllLoginMetadata(): Promise<ExternalVaultLoginMetadata[]> {
		const now = this.#now();
		if (this.#metadataCache && now < this.#metadataCache.expiresAt) {
			return this.#metadataCache.items;
		}

		const args = ["item", "list", "--categories", "Login", "--format=json", ...this.#vaultArgs()];
		const res = await this.#execFile(this.#binaryPath, args, {
			timeoutMs: this.#cliTimeoutMs,
			maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
			env: this.#buildEnv(),
		});
		if (res.exitCode !== 0) {
			return [];
		}

		const parsed = parseJsonSafe(res.stdout);
		if (!Array.isArray(parsed)) return [];

		const items: ExternalVaultLoginMetadata[] = [];
		for (const raw of parsed) {
			if (!raw || typeof raw !== "object") continue;
			const rec = raw as {
				id?: unknown;
				title?: unknown;
				additional_information?: unknown;
				urls?: unknown;
				tags?: unknown;
			};
			const id = typeof rec.id === "string" ? rec.id.trim() : "";
			if (!OP_ITEM_ID_RE.test(id)) continue;

			const allowedSet = new Set<string>();
			if (Array.isArray(rec.urls)) {
				for (const urlEntry of rec.urls) {
					const href =
						urlEntry && typeof urlEntry === "object" && typeof (urlEntry as { href?: unknown }).href === "string"
							? (urlEntry as { href: string }).href
							: null;
					if (!href) continue;
					const normalized = normalizeVaultOrigin(href);
					if (normalized) allowedSet.add(normalized);
				}
			}
			const allowedOrigins = [...allowedSet];
			if (allowedOrigins.length === 0) continue;

			const label = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : id;
			const username =
				typeof rec.additional_information === "string" && rec.additional_information.trim()
					? rec.additional_information.trim()
					: null;
			const tags = Array.isArray(rec.tags)
				? rec.tags.filter((t): t is string => typeof t === "string").map(t => t.toLowerCase())
				: [];
			items.push({
				id,
				label,
				username,
				allowedOrigins,
				hasTotp: tags.includes("totp") || tags.includes("2fa") || tags.includes("otp"),
			});
		}

		this.#metadataCache = { expiresAt: now + this.#cacheTtlMs, items };
		return items;
	}

	async listLoginsForOrigin(origin: string): Promise<ExternalVaultLoginMetadata[]> {
		const normalizedOrigin = normalizeVaultOrigin(origin);
		if (!normalizedOrigin) return [];
		const all = await this.#listAllLoginMetadata();
		return all
			.filter(item => originMatchesAllowedOrigins(normalizedOrigin, item.allowedOrigins))
			.map(item => ({ ...item, allowedOrigins: [...item.allowedOrigins] }));
	}

	async resolveSecret(id: string, currentOrigin: string, field: "password" | "totp" | "username"): Promise<string> {
		const cleanId = typeof id === "string" ? id.trim() : "";
		if (!OP_ITEM_ID_RE.test(cleanId)) {
			throw new Error(`Invalid 1Password item identifier "${id}".`);
		}
		const normalizedOrigin = normalizeVaultOrigin(currentOrigin);
		if (!normalizedOrigin) {
			throw new Error(`Invalid or insecure page origin "${currentOrigin}".`);
		}

		// Verify origin ownership strictly before resolving any secret value.
		const matching = await this.listLoginsForOrigin(normalizedOrigin);
		if (!matching.some(item => item.id === cleanId)) {
			throw new Error(`1Password item "${cleanId}" is not permitted for origin "${normalizedOrigin}".`);
		}

		if (field === "totp") {
			// NEVER combine `--otp` with `--fields` on 1Password CLI.
			const res = await this.#execFile(this.#binaryPath, ["item", "get", cleanId, "--otp", ...this.#vaultArgs()], {
				timeoutMs: this.#cliTimeoutMs,
				maxBufferBytes: 64 * 1024,
				env: this.#buildEnv(),
			});
			const code = res.stdout.trim();
			if (res.exitCode !== 0 || !code) {
				throw new Error(`1Password item "${cleanId}" does not have an available TOTP code.`);
			}
			return code;
		}

		const primarySelector = field === "password" ? "purpose=PASSWORD" : "purpose=USERNAME";
		const fallbackSelector = field === "password" ? "label=password" : "label=username";

		for (const selector of [primarySelector, fallbackSelector]) {
			const res = await this.#execFile(
				this.#binaryPath,
				["item", "get", cleanId, "--format=json", "--fields", selector, ...this.#vaultArgs()],
				{
					timeoutMs: this.#cliTimeoutMs,
					maxBufferBytes: 256 * 1024,
					env: this.#buildEnv(),
				},
			);
			if (res.exitCode !== 0) continue;
			const value = extractOpFieldValue(res.stdout);
			if (value) {
				if (field === "password") registerDynamicSecret(value);
				return value;
			}
		}

		throw new Error(`1Password item "${cleanId}" does not contain a readable ${field} field.`);
	}
}

/**
 * Read-only Bitwarden CLI (`bw`) VaultCredentialProvider.
 *
 * Security invariants:
 * - Invokes `bw` directly via `execFile` (NEVER shell-interpolated).
 * - Strictly validates `itemId` (`BW_ITEM_ID_RE`) to prevent flag injection.
 * - Passes `BW_SESSION` strictly via subprocess `env` (NEVER `--session` argv).
 * - Strips raw `login.password` and `login.totp` immediately when parsing `bw list items`
 *   so secrets are NEVER cached or returned from discovery.
 * - Verifies `currentOrigin` strictly before resolving any secret via `bw get`.
 */
export class BitwardenCliProvider implements VaultCredentialProvider {
	readonly id: BotExternalVaultProviderId = "bitwarden";
	readonly label = "Bitwarden CLI (bw)";

	readonly #binaryPath: string;
	readonly #sessionToken?: string;
	readonly #execFile: ExternalVaultExecFile;
	readonly #now: () => number;
	readonly #statusTimeoutMs: number;
	readonly #cliTimeoutMs: number;
	readonly #cacheTtlMs: number;
	readonly #baseEnv?: Record<string, string | undefined>;

	#statusCache: { expiresAt: number; result: ExternalVaultProviderProbeResult } | null = null;
	#originCache = new Map<string, { expiresAt: number; items: ExternalVaultLoginMetadata[] }>();

	constructor(config?: BitwardenCliProviderConfig, options?: ExternalVaultCliOptions) {
		this.#binaryPath = sanitizeBinaryPath(config?.binaryPath, "bw");
		this.#sessionToken = config?.sessionToken?.trim() || undefined;
		this.#execFile = options?.execFile ?? defaultExecFile;
		this.#now = options?.now ?? Date.now;
		const resolvedCliTimeout = config?.timeoutMs ?? options?.cliTimeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
		this.#statusTimeoutMs = Math.max(
			500,
			options?.statusTimeoutMs ?? Math.min(resolvedCliTimeout, DEFAULT_STATUS_TIMEOUT_MS),
		);
		this.#cliTimeoutMs = Math.max(500, resolvedCliTimeout);
		this.#cacheTtlMs = Math.max(0, options?.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS);
		this.#baseEnv = options?.baseEnv;
	}

	clearCache(): void {
		this.#statusCache = null;
		this.#originCache.clear();
	}

	#buildEnv(): Record<string, string | undefined> {
		const env: Record<string, string | undefined> = {
			...(this.#baseEnv ?? process.env),
		};
		if (this.#sessionToken) {
			env.BW_SESSION = this.#sessionToken;
		}
		return env;
	}

	async probeStatus(forceRefresh = false): Promise<ExternalVaultProviderProbeResult> {
		const now = this.#now();
		if (!forceRefresh && this.#statusCache && now < this.#statusCache.expiresAt) {
			return this.#statusCache.result;
		}

		const res = await this.#execFile(this.#binaryPath, ["status", "--raw"], {
			timeoutMs: this.#statusTimeoutMs,
			maxBufferBytes: 256 * 1024,
			env: this.#buildEnv(),
		});

		let result: ExternalVaultProviderProbeResult;
		if (res.errorCode === "ENOENT") {
			const msg = "Bitwarden CLI (bw) not found in PATH";
			result = {
				available: false,
				installed: false,
				authenticated: false,
				detail: msg,
				error: msg,
			};
		} else {
			const parsed = parseJsonSafe(res.stdout) as { status?: unknown; userEmail?: unknown } | null;
			const status = typeof parsed?.status === "string" ? parsed.status.toLowerCase() : "";
			const email =
				typeof parsed?.userEmail === "string" && parsed.userEmail.trim() ? parsed.userEmail.trim() : null;
			if (res.exitCode === 0 && status === "unlocked") {
				result = {
					available: true,
					installed: true,
					authenticated: true,
					detail: email ? `Unlocked (${email})` : "Unlocked",
					error: null,
				};
			} else if (status === "locked") {
				const msg = "Bitwarden vault is locked (set BW_SESSION or run bw unlock)";
				result = {
					available: false,
					installed: true,
					authenticated: false,
					detail: msg,
					error: msg,
				};
			} else {
				const msg = "Bitwarden CLI is not logged in";
				result = {
					available: false,
					installed: true,
					authenticated: false,
					detail: msg,
					error: msg,
				};
			}
		}

		this.#statusCache = { expiresAt: now + this.#cacheTtlMs, result };
		return result;
	}

	async isAvailable(): Promise<boolean> {
		const status = await this.probeStatus();
		return status.available;
	}

	async listLoginsForOrigin(origin: string): Promise<ExternalVaultLoginMetadata[]> {
		const normalizedOrigin = normalizeVaultOrigin(origin);
		if (!normalizedOrigin) return [];

		const now = this.#now();
		const cached = this.#originCache.get(normalizedOrigin);
		if (cached && now < cached.expiresAt) {
			return cached.items.map(item => ({ ...item, allowedOrigins: [...item.allowedOrigins] }));
		}

		const res = await this.#execFile(
			this.#binaryPath,
			["list", "items", "--url", normalizedOrigin, "--nointeraction"],
			{
				timeoutMs: this.#cliTimeoutMs,
				maxBufferBytes: DEFAULT_MAX_BUFFER_BYTES,
				env: this.#buildEnv(),
			},
		);
		if (res.exitCode !== 0) {
			return [];
		}

		const parsed = parseJsonSafe(res.stdout);
		if (!Array.isArray(parsed)) return [];

		const items: ExternalVaultLoginMetadata[] = [];
		for (const raw of parsed) {
			if (!raw || typeof raw !== "object") continue;
			const rec = raw as {
				id?: unknown;
				type?: unknown;
				name?: unknown;
				login?: {
					username?: unknown;
					totp?: unknown;
					uris?: unknown;
				};
			};
			// Bitwarden type === 1 is Login.
			if (rec.type !== 1) continue;
			const id = typeof rec.id === "string" ? rec.id.trim() : "";
			if (!BW_ITEM_ID_RE.test(id)) continue;

			const allowedSet = new Set<string>();
			if (Array.isArray(rec.login?.uris)) {
				for (const uriEntry of rec.login.uris) {
					if (!uriEntry || typeof uriEntry !== "object") continue;
					const uriRec = uriEntry as { uri?: unknown; match?: unknown };
					// Bitwarden match === 5 means "Never" match this URI.
					if (uriRec.match === 5) continue;
					if (typeof uriRec.uri !== "string") continue;
					const normalized = normalizeVaultOrigin(uriRec.uri);
					if (normalized) allowedSet.add(normalized);
				}
			}
			const allowedOrigins = [...allowedSet];
			if (allowedOrigins.length === 0) continue;
			if (!originMatchesAllowedOrigins(normalizedOrigin, allowedOrigins)) continue;

			const label = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
			const username =
				typeof rec.login?.username === "string" && rec.login.username.trim() ? rec.login.username.trim() : null;
			const hasTotp = typeof rec.login?.totp === "string" && rec.login.totp.trim().length > 0;

			// Explicitly construct metadata-only record; raw `password` / `totp` from `bw list items` are discarded immediately.
			items.push({
				id,
				label,
				username,
				allowedOrigins,
				hasTotp,
			});
		}

		// Bound origin cache size so long-running hosts cannot accumulate unbounded entries.
		if (this.#originCache.size >= 64) {
			const oldestKey = this.#originCache.keys().next().value;
			if (oldestKey !== undefined) this.#originCache.delete(oldestKey);
		}
		this.#originCache.set(normalizedOrigin, { expiresAt: now + this.#cacheTtlMs, items });
		return items.map(item => ({ ...item, allowedOrigins: [...item.allowedOrigins] }));
	}

	async resolveSecret(id: string, currentOrigin: string, field: "password" | "totp" | "username"): Promise<string> {
		const cleanId = typeof id === "string" ? id.trim() : "";
		if (!BW_ITEM_ID_RE.test(cleanId)) {
			throw new Error(`Invalid Bitwarden item identifier "${id}".`);
		}
		const normalizedOrigin = normalizeVaultOrigin(currentOrigin);
		if (!normalizedOrigin) {
			throw new Error(`Invalid or insecure page origin "${currentOrigin}".`);
		}

		// Verify origin ownership strictly before calling `bw get`.
		const matching = await this.listLoginsForOrigin(normalizedOrigin);
		if (!matching.some(item => item.id === cleanId)) {
			throw new Error(`Bitwarden item "${cleanId}" is not permitted for origin "${normalizedOrigin}".`);
		}

		const subcommand = field === "totp" ? "totp" : field === "username" ? "username" : "password";
		const res = await this.#execFile(this.#binaryPath, ["get", subcommand, cleanId, "--nointeraction"], {
			timeoutMs: this.#cliTimeoutMs,
			maxBufferBytes: 64 * 1024,
			env: this.#buildEnv(),
		});
		const value = res.stdout.trim();
		if (res.exitCode !== 0 || !value) {
			throw new Error(`Bitwarden item "${cleanId}" does not contain a readable ${field} field.`);
		}
		if (field === "password") registerDynamicSecret(value);
		return value;
	}
}

export function createExternalVaultProvider(
	id: BotExternalVaultProviderId,
	config?: ExternalVaultProviderRuntimeConfig,
	options?: ExternalVaultCliOptions,
): OnePasswordCliProvider | BitwardenCliProvider {
	if (id === "1password") {
		return new OnePasswordCliProvider(
			{
				binaryPath: config?.binaryPath,
				vault: config?.vault,
				serviceAccountToken: config?.serviceAccountToken,
				timeoutMs: config?.timeoutMs,
			},
			options,
		);
	}
	return new BitwardenCliProvider(
		{
			binaryPath: config?.binaryPath,
			sessionToken: config?.sessionToken,
			timeoutMs: config?.timeoutMs,
		},
		options,
	);
}

export async function buildExternalVaultProviderStatus(
	id: BotExternalVaultProviderId,
	config: BotExternalVaultProviderConfig,
	options?: ExternalVaultCliOptions & { runtimeConfig?: ExternalVaultProviderRuntimeConfig; forceRefresh?: boolean },
): Promise<BotExternalVaultProviderStatus> {
	const merged: ExternalVaultProviderRuntimeConfig = {
		binaryPath: config.binaryPath,
		vault: config.vault,
		serviceAccountToken: config.serviceAccountToken,
		sessionToken: config.sessionToken,
		timeoutMs: config.timeoutMs,
		...options?.runtimeConfig,
	};
	const now = options?.now ? options.now() : Date.now();
	const hasToken =
		id === "1password" ? Boolean(merged.serviceAccountToken?.trim()) : Boolean(merged.sessionToken?.trim());
	const configured = Boolean(config.enabled || merged.binaryPath?.trim() || merged.vault?.trim() || hasToken);
	const provider = createExternalVaultProvider(id, merged, options);
	const probe = await provider.probeStatus(options?.forceRefresh === true);
	return {
		id,
		label: provider.label,
		enabled: Boolean(config.enabled),
		available: probe.available,
		configured,
		binaryPath: merged.binaryPath ?? null,
		vault: merged.vault ?? null,
		hasToken,
		lastCheckedAt: now,
		error: probe.error,
	};
}
