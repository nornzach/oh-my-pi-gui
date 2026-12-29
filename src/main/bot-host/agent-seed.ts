import { Database } from "bun:sqlite";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Minimal structural SQLite handle compatible with both `bun:sqlite` (`Database`)
 * and `node:sqlite` (`DatabaseSync`).
 */
export interface SqliteSchemaStatement {
	all(...params: unknown[]): unknown[];
	get(...params: unknown[]): unknown;
	run(...params: unknown[]): unknown;
}

export interface SqliteSchemaDb {
	prepare(sql: string): SqliteSchemaStatement;
	exec(sql: string): unknown;
}

interface BunYamlApi {
	parse(input: string): unknown;
	stringify(value: unknown, replacer?: null, space?: number): string;
}

function getBunYaml(): BunYamlApi | null {
	const candidate = (Bun as unknown as { YAML?: Partial<BunYamlApi> }).YAML;
	if (candidate && typeof candidate.parse === "function" && typeof candidate.stringify === "function") {
		return candidate as BunYamlApi;
	}
	return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function escapeSqlIdent(value: string): string {
	return value.replaceAll('"', '""');
}

function getTableColumns(db: SqliteSchemaDb, tableName: string): Set<string> {
	const rows = db.prepare(`PRAGMA table_info("${escapeSqlIdent(tableName)}")`).all() as Array<{ name?: string }>;
	const cols = new Set<string>();
	for (const row of rows) {
		if (typeof row?.name === "string" && row.name) cols.add(row.name);
	}
	return cols;
}

function hasTable(db: SqliteSchemaDb, tableName: string): boolean {
	const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(tableName) as
		| { name?: string }
		| null
		| undefined;
	return Boolean(row?.name);
}

function hasAllV8FrecencyColumns(cols: Set<string>): boolean {
	return cols.has("frecency") && cols.has("frecency_at") && cols.has("frecency_count");
}

function hasAnyFrecencyColumn(cols: Set<string>): boolean {
	return cols.has("frecency") || cols.has("frecency_at") || cols.has("frecency_count");
}

/**
 * Inspect `agent.db` schema structure (matching `packages/coding-agent/src/session/agent-storage.ts`)
 * and repair missing or under-reported `schema_version` rows so `omp` never attempts duplicate
 * `ALTER TABLE ... ADD COLUMN frecency` migrations on boot.
 *
 * - Both `command_usage` and `hint_usage` having `frecency`, `frecency_at`, and `frecency_count` => version >= 8.
 * - Either table having any frecency column => version >= 7 (triggers safe column-wise repair in `AgentStorage`).
 * - Neither table having frecency columns => preserves existing version (never fabricates v8 when columns are absent).
 */
export function ensureAgentDbSchemaVersion(db: SqliteSchemaDb): number {
	const cmdCols = getTableColumns(db, "command_usage");
	const hintCols = getTableColumns(db, "hint_usage");

	let inferredVersion = 0;
	if (hasAllV8FrecencyColumns(cmdCols) && hasAllV8FrecencyColumns(hintCols)) {
		inferredVersion = 8;
	} else if (hasAnyFrecencyColumn(cmdCols) || hasAnyFrecencyColumn(hintCols)) {
		inferredVersion = 7;
	}

	let currentVersion = 0;
	if (hasTable(db, "schema_version")) {
		const versionRow = db.prepare("SELECT MAX(version) AS version FROM schema_version").get() as
			| { version?: number | null }
			| null
			| undefined;
		if (typeof versionRow?.version === "number" && Number.isFinite(versionRow.version)) {
			currentVersion = versionRow.version;
		}
	}

	if (inferredVersion > currentVersion) {
		db.exec("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);");
		db.prepare("INSERT OR REPLACE INTO schema_version(version) VALUES (?)").run(inferredVersion);
		return inferredVersion;
	}
	return currentVersion;
}

function mergeProviderModelLists(existingModels: unknown[], seedModels: unknown[]): unknown[] {
	const merged: unknown[] = [];
	const indexById = new Map<string, number>();
	const seenNoId = new Set<string>();

	for (const entry of existingModels) {
		if (isPlainRecord(entry) && typeof entry.id === "string" && entry.id.trim()) {
			const id = entry.id.trim();
			if (!indexById.has(id)) {
				indexById.set(id, merged.length);
				merged.push({ ...entry });
			} else {
				const idx = indexById.get(id)!;
				merged[idx] = { ...(merged[idx] as Record<string, unknown>), ...entry };
			}
		} else {
			const key = JSON.stringify(entry);
			if (!seenNoId.has(key)) {
				seenNoId.add(key);
				merged.push(entry);
			}
		}
	}

	for (const entry of seedModels) {
		if (isPlainRecord(entry) && typeof entry.id === "string" && entry.id.trim()) {
			const id = entry.id.trim();
			const existingIdx = indexById.get(id);
			if (existingIdx !== undefined) {
				const prev = merged[existingIdx] as Record<string, unknown>;
				merged[existingIdx] = { ...prev, ...entry };
			} else {
				indexById.set(id, merged.length);
				merged.push({ ...entry });
			}
		} else {
			const key = JSON.stringify(entry);
			if (!seenNoId.has(key)) {
				seenNoId.add(key);
				merged.push(entry);
			}
		}
	}

	return merged;
}

export interface MergeModelsYamlOptions {
	/**
	 * When true (explicit/auto model-catalog sync from desktop), incoming local provider fields
	 * (`baseUrl`, `apiKey`, `api`, `headers`, `models`) override existing remote fields for shared
	 * provider keys so edits and model removals propagate cleanly while remote-only providers survive.
	 */
	preferSeed?: boolean;
	/** Provider keys explicitly removed locally that should also be pruned from the remote `models.yml`. */
	removedProviders?: readonly string[];
}

function deepCloneValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(item => deepCloneValue(item));
	}
	if (isPlainRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			if (v !== undefined) {
				out[k] = deepCloneValue(v);
			}
		}
		return out;
	}
	return value;
}

function mergeProviderDefinition(
	existingProvider: Record<string, unknown>,
	seedProvider: Record<string, unknown>,
	preferSeed = false,
): Record<string, unknown> {
	if (preferSeed) {
		// Incoming local provider definition is authoritative for this key so cleared optional fields
		// (apiKey, headers, discovery, compat, auth, authHeader, models, disableStrictTools, transport, type)
		// are cleanly removed on remote.
		return deepCloneValue(seedProvider) as Record<string, unknown>;
	}

	const merged: Record<string, unknown> = { ...seedProvider, ...existingProvider };

	for (const [key, seedVal] of Object.entries(seedProvider)) {
		if (key === "models") continue;
		const existingVal = existingProvider[key];
		if (isPlainRecord(existingVal) && isPlainRecord(seedVal)) {
			merged[key] = { ...seedVal, ...existingVal };
		}
	}

	const existingModels = Array.isArray(existingProvider.models) ? existingProvider.models : null;
	const seedModels = Array.isArray(seedProvider.models) ? seedProvider.models : null;
	if (existingModels && seedModels) {
		merged.models = mergeProviderModelLists(existingModels, seedModels);
	} else if (seedModels && !existingModels) {
		merged.models = seedModels;
	} else if (existingModels) {
		merged.models = existingModels;
	}

	return merged;
}

/**
 * Deep-merge portable `models.yml` provider definitions:
 * - Default (`preferSeed: false`): preserves remote-only providers, settings (e.g. `baseUrl`),
 *   and remote-only models while adding new local providers and merging models by `id`.
 * - Sync mode (`preferSeed: true`): incoming local edits (`baseUrl`, `apiKey`, `headers`, `models`)
 *   authoritatively update shared provider keys and prune any `removedProviders`, while still
 *   preserving unrelated remote-only providers.
 */
export function mergeModelsYamlStrings(
	existingRaw: string | null,
	seedRaw: string,
	options?: MergeModelsYamlOptions,
): string {
	const preferSeed = options?.preferSeed === true;
	const removedSet = new Set(
		(options?.removedProviders ?? []).map(p => (typeof p === "string" ? p.trim() : "")).filter(Boolean),
	);
	const yamlApi = getBunYaml();
	if (!existingRaw?.trim()) {
		return seedRaw.trim() ? seedRaw : "providers: {}\n";
	}
	if (!yamlApi) return preferSeed && seedRaw.trim() ? seedRaw : existingRaw;
	try {
		const existing = yamlApi.parse(existingRaw);
		const seed = seedRaw.trim() ? yamlApi.parse(seedRaw) : { providers: {} };
		if (!isPlainRecord(existing) || !isPlainRecord(seed)) return existingRaw;
		const existingProviders = isPlainRecord(existing.providers) ? existing.providers : {};
		const seedProviders = isPlainRecord(seed.providers) ? seed.providers : {};

		const mergedProviders: Record<string, unknown> = {};
		const providerNames = new Set([...Object.keys(seedProviders), ...Object.keys(existingProviders)]);
		for (const name of providerNames) {
			if (removedSet.has(name) && !(name in seedProviders)) continue;
			const exVal = existingProviders[name];
			const sdVal = seedProviders[name];
			if (isPlainRecord(exVal) && isPlainRecord(sdVal)) {
				mergedProviders[name] = mergeProviderDefinition(exVal, sdVal, preferSeed);
			} else if (preferSeed && sdVal !== undefined) {
				mergedProviders[name] = sdVal;
			} else if (exVal !== undefined) {
				mergedProviders[name] = exVal;
			} else {
				mergedProviders[name] = sdVal;
			}
		}

		const rootMerged: Record<string, unknown> = preferSeed
			? { ...existing, ...seed, providers: mergedProviders }
			: { ...seed, ...existing, providers: mergedProviders };
		if (preferSeed && !Object.hasOwn(seed, "fallbackImageCountBudget")) {
			delete rootMerged.fallbackImageCountBudget;
		}
		return `${yamlApi.stringify(rootMerged, null, 2).trimEnd()}\n`;
	} catch {
		return existingRaw;
	}
}

interface RawAuthCredentialRow {
	id?: number;
	provider: string;
	credential_type: string;
	data: string;
	identity_key?: string | null;
	created_at?: number | null;
	updated_at?: number | null;
	disabled_cause?: string | null;
	salt?: string | null;
	[key: string]: unknown;
}

function parseCredentialJson(rawData: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(rawData) as unknown;
		return isPlainRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function readNonEmptyString(obj: Record<string, unknown> | null, ...keys: string[]): string | null {
	if (!obj) return null;
	for (const key of keys) {
		const value = obj[key];
		if (typeof value === "string" && value.trim()) {
			return value.trim();
		}
	}
	return null;
}

function canonicalizeIdentityKey(raw: string): string {
	const trimmed = raw.trim();
	const lower = trimmed.toLowerCase();
	if (lower.startsWith("account:") || lower.startsWith("acct:")) {
		return `acct:${trimmed.slice(trimmed.indexOf(":") + 1).trim()}`;
	}
	if (lower.startsWith("email:")) {
		return `email:${trimmed
			.slice(trimmed.indexOf(":") + 1)
			.trim()
			.toLowerCase()}`;
	}
	if (lower.startsWith("user:") || lower.startsWith("sub:")) {
		return `sub:${trimmed.slice(trimmed.indexOf(":") + 1).trim()}`;
	}
	if (lower.startsWith("label:")) {
		return `label:${trimmed.slice(trimmed.indexOf(":") + 1).trim()}`;
	}
	if (lower.startsWith("project:") || lower.startsWith("proj:")) {
		return `proj:${trimmed.slice(trimmed.indexOf(":") + 1).trim()}`;
	}
	return `idkey:${trimmed}`;
}

/**
 * Compute an explicit account identity key for a credential row when one exists
 * (`identity_key`, `accountId`, `email`, `userId`/`id`/`sub`/`account`, `label`/`name`, `projectId`).
 * Canonicalizes `identity_key` and JSON-derived identities into one shared namespace so modern
 * and legacy rows match cleanly. Returns `null` for anonymous/unkeyed credentials.
 */
function extractExplicitCredentialIdentity(row: RawAuthCredentialRow): string | null {
	if (typeof row.identity_key === "string" && row.identity_key.trim()) {
		return canonicalizeIdentityKey(row.identity_key);
	}
	const parsed = parseCredentialJson(row.data);
	const accountId = readNonEmptyString(parsed, "accountId", "account_id");
	if (accountId) return `acct:${accountId}`;
	const email = readNonEmptyString(parsed, "email");
	if (email) return `email:${email.toLowerCase()}`;
	const subject = readNonEmptyString(parsed, "userId", "user_id", "id", "sub", "account");
	if (subject) return `sub:${subject}`;
	const label = readNonEmptyString(parsed, "label", "name");
	if (label) return `label:${label}`;
	const projectId = readNonEmptyString(parsed, "projectId", "project_id");
	if (projectId) return `proj:${projectId}`;
	return null;
}

function extractCredentialExpiry(rawData: string): number {
	const parsed = parseCredentialJson(rawData);
	if (!parsed) return 0;
	for (const key of ["expires", "expiresAt", "expires_at"]) {
		const value = parsed[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return 0;
}

function toFiniteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isIncomingCredentialFresher(incoming: RawAuthCredentialRow, existing: RawAuthCredentialRow): boolean {
	if (incoming.data === existing.data) return false;
	const inExpires = extractCredentialExpiry(incoming.data);
	const exExpires = extractCredentialExpiry(existing.data);
	if (incoming.credential_type === "oauth" && inExpires > 0 && exExpires > 0) {
		if (inExpires > exExpires) return true;
		if (inExpires < exExpires) return false;
	}
	const inUpdated = toFiniteNumber(incoming.updated_at);
	const exUpdated = toFiniteNumber(existing.updated_at);
	if (inUpdated > exUpdated) return true;
	if (inExpires > exExpires) return true;
	return false;
}

function ensureAuthCredentialsTableFromSeed(seedDb: Database, targetDb: Database): boolean {
	if (hasTable(targetDb, "auth_credentials")) return true;
	const tableDef = seedDb
		.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='auth_credentials'")
		.get() as { sql?: string | null } | null;
	if (!tableDef?.sql) return false;

	targetDb.exec(tableDef.sql);

	const indexDefs = seedDb
		.query("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='auth_credentials' AND sql IS NOT NULL")
		.all() as Array<{ sql?: string | null }>;
	for (const idx of indexDefs) {
		if (!idx?.sql) continue;
		try {
			targetDb.exec(idx.sql);
		} catch {
			// ignore index already exists or incompatible partial index expression
		}
	}

	if (hasTable(seedDb, "auth_schema_version") && !hasTable(targetDb, "auth_schema_version")) {
		const verDef = seedDb
			.query("SELECT sql FROM sqlite_master WHERE type='table' AND name='auth_schema_version'")
			.get() as { sql?: string | null } | null;
		if (verDef?.sql) {
			try {
				targetDb.exec(verDef.sql);
				const verCols = [...getTableColumns(seedDb, "auth_schema_version")];
				if (verCols.length > 0) {
					const colList = verCols.map(c => `"${escapeSqlIdent(c)}"`).join(", ");
					const rows = seedDb.query(`SELECT ${colList} FROM auth_schema_version`).all() as Array<
						Record<string, unknown>
					>;
					const insertVer = targetDb.query(
						`INSERT OR IGNORE INTO auth_schema_version (${colList}) VALUES (${verCols.map(() => "?").join(", ")})`,
					);
					for (const row of rows) {
						insertVer.run(...(verCols.map(c => row[c] ?? null) as Array<string | number | null | Uint8Array>));
					}
				}
			} catch {
				// auth_schema_version copy is best-effort
			}
		}
	}

	return hasTable(targetDb, "auth_credentials");
}

/**
 * Merge active, unsealed `auth_credentials` rows from an incoming seed `agent.db` into
 * an existing host `agent.db` via SQLite transactions:
 * - Sets `PRAGMA busy_timeout = 5000` on both databases.
 * - Calls `ensureAgentDbSchemaVersion(targetDb)` so broken/under-reported `schema_version` self-heals.
 * - Creates `auth_credentials` (and its indexes) from `seedDb`'s `sqlite_master` DDL when missing in `targetDb`.
 * - Discovers columns dynamically via `PRAGMA table_info(auth_credentials)`.
 * - Matches existing credentials by provider + credential identity (explicit identity or anonymous type):
 *   - Inserts missing providers and additional accounts/credential types cleanly.
 *   - Refreshes stale OAuth tokens (including rotating refresh tokens) and fresher named credentials.
 *   - Preserves remote-only providers/accounts and avoids clobbering existing remote anonymous API keys.
 */
export async function mergeAgentDbCredentials(
	targetDbPath: string,
	seedDbBytes: Uint8Array | null,
	options?: {
		preferSeedApiKey?: boolean;
		removedCredentialProviders?: readonly string[];
	},
): Promise<number> {
	const removedProviders = new Set(
		(options?.removedCredentialProviders ?? []).map(p => (typeof p === "string" ? p.trim() : "")).filter(Boolean),
	);
	const hasSeedBytes = Boolean(seedDbBytes && seedDbBytes.byteLength > 0);
	if (!hasSeedBytes && removedProviders.size === 0) return 0;

	let tmpDir: string | null = null;
	let seedDb: Database | null = null;
	let targetDb: Database | null = null;
	try {
		if (!hasSeedBytes) {
			const existingStat = await fs.stat(targetDbPath).catch(() => null);
			if (!existingStat || existingStat.size === 0) return 0;
		}

		targetDb = new Database(targetDbPath);
		targetDb.exec("PRAGMA busy_timeout = 5000;");
		ensureAgentDbSchemaVersion(targetDb);

		let incomingRows: RawAuthCredentialRow[] = [];
		if (hasSeedBytes && seedDbBytes) {
			tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-merge-"));
			const seedPath = path.join(tmpDir, "seed.db");
			await fs.chmod(tmpDir, 0o700);
			await fs.writeFile(seedPath, seedDbBytes, { mode: 0o600 });

			seedDb = new Database(seedPath, { readonly: true });
			seedDb.exec("PRAGMA busy_timeout = 5000;");

			if (hasTable(seedDb, "auth_credentials") && ensureAuthCredentialsTableFromSeed(seedDb, targetDb)) {
				const seedCols = getTableColumns(seedDb, "auth_credentials");
				const targetColsCheck = getTableColumns(targetDb, "auth_credentials");
				const hasRequiredCols = ["provider", "credential_type", "data"].every(
					required => seedCols.has(required) && targetColsCheck.has(required),
				);
				if (hasRequiredCols) {
					const seedSelectCols = [...seedCols].filter(col => col !== "id");
					const seedWhere: string[] = [];
					if (seedCols.has("disabled_cause")) seedWhere.push("disabled_cause IS NULL");
					if (seedCols.has("salt")) seedWhere.push("salt IS NULL");
					const seedWhereClause = seedWhere.length > 0 ? ` WHERE ${seedWhere.join(" AND ")}` : "";
					incomingRows = seedDb
						.query(
							`SELECT ${seedSelectCols.map(c => `"${escapeSqlIdent(c)}"`).join(", ")} FROM auth_credentials${seedWhereClause}`,
						)
						.all() as RawAuthCredentialRow[];
				}
			}
		}

		if (!hasTable(targetDb, "auth_credentials")) return 0;
		const targetCols = getTableColumns(targetDb, "auth_credentials");
		if (!targetCols.has("provider")) return 0;

		const incomingProviders = new Set(incomingRows.map(row => row.provider));
		const providersToDelete = [...removedProviders].filter(p => !incomingProviders.has(p));

		if (incomingRows.length === 0 && providersToDelete.length === 0) return 0;

		const canMergeIncoming = incomingRows.length > 0 && targetCols.has("credential_type") && targetCols.has("data");

		const targetSelectCols = [...targetCols];
		const targetWhere = targetCols.has("disabled_cause") ? " WHERE disabled_cause IS NULL" : "";
		const existingRows = canMergeIncoming
			? (targetDb
					.query(
						`SELECT ${targetSelectCols.map(c => `"${escapeSqlIdent(c)}"`).join(", ")} FROM auth_credentials${targetWhere}`,
					)
					.all() as RawAuthCredentialRow[])
			: [];

		// Prepare dynamic INSERT columns from target table schema (excluding auto-increment id).
		const insertCols = [...targetCols].filter(col => col !== "id");
		const insertSql = `INSERT INTO auth_credentials (${insertCols.map(c => `"${escapeSqlIdent(c)}"`).join(", ")}) VALUES (${insertCols.map(() => "?").join(", ")})`;
		const insertStmt = canMergeIncoming ? targetDb.query(insertSql) : null;

		// Prepare dynamic UPDATE statement when target table has an `id` column.
		const canUpdateById = targetCols.has("id");
		const updateCols = ["credential_type", "data"];
		if (targetCols.has("identity_key")) updateCols.push("identity_key");
		if (targetCols.has("updated_at")) updateCols.push("updated_at");
		if (targetCols.has("disabled_cause")) updateCols.push("disabled_cause");
		if (targetCols.has("salt")) updateCols.push("salt");
		const updateStmt =
			canMergeIncoming && canUpdateById
				? targetDb.query(
						`UPDATE auth_credentials SET ${updateCols.map(c => `"${escapeSqlIdent(c)}" = ?`).join(", ")} WHERE id = ?`,
					)
				: null;

		const deleteStmt =
			providersToDelete.length > 0 ? targetDb.query("DELETE FROM auth_credentials WHERE provider = ?") : null;

		const nowSec = Math.floor(Date.now() / 1000);
		let mergedCount = 0;

		const tx = targetDb.transaction(() => {
			if (deleteStmt) {
				for (const provider of providersToDelete) {
					const res = deleteStmt.run(provider) as { changes?: number } | undefined;
					const changes = typeof res?.changes === "number" ? res.changes : 0;
					if (changes > 0) mergedCount += changes;
				}
			}

			if (!canMergeIncoming || !insertStmt) return;

			for (const incoming of incomingRows) {
				const sameProvider = existingRows.filter(row => row.provider === incoming.provider);
				const incomingIdentity = extractExplicitCredentialIdentity(incoming);

				// Skip exact duplicate credentials already present.
				if (
					sameProvider.some(row => row.credential_type === incoming.credential_type && row.data === incoming.data)
				) {
					continue;
				}

				const doInsert = () => {
					const values = insertCols.map(col => {
						if (col === "disabled_cause" || col === "salt") return null;
						if (col === "created_at") return incoming.created_at ?? nowSec;
						if (col === "updated_at") return incoming.updated_at ?? nowSec;
						const val = incoming[col];
						return val === undefined ? null : val;
					});
					insertStmt.run(...(values as Array<string | number | null | Uint8Array>));
					existingRows.push({
						...incoming,
						created_at: incoming.created_at ?? nowSec,
						updated_at: incoming.updated_at ?? nowSec,
						disabled_cause: null,
						salt: null,
					});
					mergedCount += 1;
				};

				const doUpdate = (target: RawAuthCredentialRow) => {
					if (!updateStmt || typeof target.id !== "number") return;
					const nextUpdatedAt = Math.max(toFiniteNumber(incoming.updated_at), nowSec);
					const values: Array<string | number | null | Uint8Array> = [];
					for (const col of updateCols) {
						if (col === "credential_type") values.push(incoming.credential_type);
						else if (col === "data") values.push(incoming.data);
						else if (col === "identity_key") values.push(incoming.identity_key ?? target.identity_key ?? null);
						else if (col === "updated_at") values.push(nextUpdatedAt);
						else values.push(null);
					}
					values.push(target.id);
					updateStmt.run(...values);
					target.credential_type = incoming.credential_type;
					target.data = incoming.data;
					if (targetCols.has("identity_key"))
						target.identity_key = incoming.identity_key ?? target.identity_key ?? null;
					if (targetCols.has("updated_at")) target.updated_at = nextUpdatedAt;
					mergedCount += 1;
				};

				if (sameProvider.length === 0) {
					doInsert();
					continue;
				}

				if (incomingIdentity !== null) {
					const identityMatch = sameProvider.find(
						row => extractExplicitCredentialIdentity(row) === incomingIdentity,
					);
					if (identityMatch) {
						if (
							isIncomingCredentialFresher(incoming, identityMatch) ||
							(options?.preferSeedApiKey === true &&
								incoming.credential_type === "api_key" &&
								incoming.data !== identityMatch.data)
						) {
							doUpdate(identityMatch);
						}
					} else {
						doInsert();
					}
					continue;
				}

				// Incoming row has no explicit identity (anonymous credential).
				const anonymousSameType = sameProvider.find(
					row =>
						row.credential_type === incoming.credential_type && extractExplicitCredentialIdentity(row) === null,
				);
				if (!anonymousSameType) {
					// Different credential_type (e.g. adding api_key alongside oauth, or anonymous oauth alongside named account).
					doInsert();
					continue;
				}
				// Refresh stale anonymous OAuth tokens when newer; update anonymous API keys during explicit seed sync
				// when the local key changed regardless of clock skew (still preserving remote-only providers not in the seed).
				if (incoming.credential_type === "oauth" && isIncomingCredentialFresher(incoming, anonymousSameType)) {
					doUpdate(anonymousSameType);
				} else if (
					options?.preferSeedApiKey === true &&
					incoming.credential_type === "api_key" &&
					incoming.data !== anonymousSameType.data
				) {
					doUpdate(anonymousSameType);
				}
			}
		});
		tx();
		return mergedCount;
	} catch {
		return 0;
	} finally {
		try {
			seedDb?.close();
		} catch {
			// ignore
		}
		try {
			targetDb?.close();
		} catch {
			// ignore
		}
		if (tmpDir) {
			await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

const PORTABLE_PLUGIN_CACHE_RE = /(?:^|[/\\])plugins[/\\]cache[/\\]plugins[/\\]([a-zA-Z0-9._-]+)$/;
const PORTABLE_MARKETPLACE_CATALOG_RE =
	/(?:^|[/\\])plugins[/\\]cache[/\\]marketplaces[/\\]([a-zA-Z0-9._-]+)[/\\]marketplace\.json$/;

function joinTargetOmpPath(targetOmpRoot: string, ...segments: string[]): string {
	const cleanRoot = targetOmpRoot.replace(/[/\\]+$/, "");
	if (!cleanRoot) {
		return segments.join("/");
	}
	const usePosix = cleanRoot.startsWith("/");
	if (usePosix) {
		return [cleanRoot, ...segments].join("/");
	}
	return path.join(cleanRoot, ...segments);
}

/**
 * Merge legacy `auth.json` provider records non-destructively, keeping existing remote keys
 * while adding missing provider keys from the incoming seed.
 */
export function mergeAuthJsonStrings(
	existingRaw: string | null,
	seedRaw: string,
	options?: { preferSeed?: boolean; removedProviders?: readonly string[] },
): string {
	const preferSeed = options?.preferSeed === true;
	const removedSet = new Set(
		(options?.removedProviders ?? []).map(p => (typeof p === "string" ? p.trim() : "")).filter(Boolean),
	);
	if (!existingRaw?.trim()) {
		return seedRaw.trim() ? seedRaw : "{}\n";
	}
	try {
		const existing = JSON.parse(existingRaw) as unknown;
		const seed = seedRaw.trim() ? (JSON.parse(seedRaw) as unknown) : {};
		if (isPlainRecord(existing) && isPlainRecord(seed)) {
			const merged: Record<string, unknown> = preferSeed ? { ...existing, ...seed } : { ...seed, ...existing };
			for (const removed of removedSet) {
				if (!Object.hasOwn(seed, removed)) {
					delete merged[removed];
				}
			}
			return `${JSON.stringify(merged, null, 2)}\n`;
		}
	} catch {
		// fall back to incoming seed when existing auth.json is malformed
	}
	return seedRaw.trim() ? seedRaw : existingRaw;
}

/**
 * Merge `installed_plugins.json` non-destructively while rewriting portable/source
 * `installPath` values to `<targetOmpRoot>/plugins/cache/plugins/<dirName>`.
 */
export function mergeInstalledPluginsJson(existingRaw: string | null, seedRaw: string, targetOmpRoot: string): string {
	try {
		const seedParsed = JSON.parse(seedRaw) as unknown;
		if (!isPlainRecord(seedParsed) || !isPlainRecord(seedParsed.plugins)) {
			return existingRaw?.trim() ? existingRaw : seedRaw;
		}
		const existingParsed = existingRaw?.trim() ? (JSON.parse(existingRaw) as unknown) : null;
		const existingPlugins =
			isPlainRecord(existingParsed) && isPlainRecord(existingParsed.plugins)
				? ({ ...existingParsed.plugins } as Record<string, unknown>)
				: {};

		for (const [pluginKey, rawEntries] of Object.entries(seedParsed.plugins)) {
			if (!Array.isArray(rawEntries)) continue;
			const rewrittenEntries: Record<string, unknown>[] = [];
			for (const item of rawEntries) {
				if (!isPlainRecord(item)) continue;
				const rawPath = typeof item.installPath === "string" ? item.installPath.trim() : "";
				const match = PORTABLE_PLUGIN_CACHE_RE.exec(rawPath);
				if (!match?.[1]) continue;
				rewrittenEntries.push({
					...item,
					scope: "user",
					installPath: joinTargetOmpPath(targetOmpRoot, "plugins", "cache", "plugins", match[1]),
				});
			}
			if (rewrittenEntries.length === 0) continue;
			const prevEntries = Array.isArray(existingPlugins[pluginKey])
				? (existingPlugins[pluginKey] as unknown[]).filter(e => isPlainRecord(e) && e.scope !== "user")
				: [];
			existingPlugins[pluginKey] = [...rewrittenEntries, ...prevEntries];
		}

		const version =
			(isPlainRecord(existingParsed) && typeof existingParsed.version === "number"
				? existingParsed.version
				: undefined) ?? (typeof seedParsed.version === "number" ? seedParsed.version : 2);
		return `${JSON.stringify({ version, plugins: existingPlugins }, null, 2)}\n`;
	} catch {
		return existingRaw?.trim() ? existingRaw : seedRaw;
	}
}

/**
 * Merge `marketplaces.json` non-destructively by marketplace `name`, rewriting
 * portable/source `catalogPath` values to `<targetOmpRoot>/plugins/cache/marketplaces/<name>/marketplace.json`.
 */
export function mergeMarketplacesJson(existingRaw: string | null, seedRaw: string, targetOmpRoot: string): string {
	try {
		const seedParsed = JSON.parse(seedRaw) as unknown;
		if (!isPlainRecord(seedParsed) || !Array.isArray(seedParsed.marketplaces)) {
			return existingRaw?.trim() ? existingRaw : seedRaw;
		}
		const existingParsed = existingRaw?.trim() ? (JSON.parse(existingRaw) as unknown) : null;
		const existingList =
			isPlainRecord(existingParsed) && Array.isArray(existingParsed.marketplaces)
				? (existingParsed.marketplaces as unknown[]).filter(isPlainRecord)
				: [];
		const byName = new Map<string, Record<string, unknown>>();
		for (const item of existingList) {
			if (typeof item.name === "string" && item.name.trim()) {
				byName.set(item.name.trim().toLowerCase(), { ...item });
			}
		}
		for (const item of seedParsed.marketplaces) {
			if (!isPlainRecord(item) || typeof item.name !== "string" || !item.name.trim()) continue;
			const key = item.name.trim().toLowerCase();
			if (byName.has(key)) continue;
			const next: Record<string, unknown> = { ...item };
			if (typeof next.catalogPath === "string") {
				const match = PORTABLE_MARKETPLACE_CATALOG_RE.exec(next.catalogPath.trim());
				if (match?.[1]) {
					next.catalogPath = joinTargetOmpPath(
						targetOmpRoot,
						"plugins",
						"cache",
						"marketplaces",
						match[1],
						"marketplace.json",
					);
				}
			}
			byName.set(key, next);
		}
		const version =
			(isPlainRecord(existingParsed) && typeof existingParsed.version === "number"
				? existingParsed.version
				: undefined) ?? (typeof seedParsed.version === "number" ? seedParsed.version : 1);
		return `${JSON.stringify({ version, marketplaces: Array.from(byName.values()) }, null, 2)}\n`;
	} catch {
		return existingRaw?.trim() ? existingRaw : seedRaw;
	}
}
