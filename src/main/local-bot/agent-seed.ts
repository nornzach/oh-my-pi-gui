import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { isSensitiveSecretKey, redactBotSecrets } from "../../shared/bot-core/secrets";
import type { LocalModelAuthSeedSnapshot } from "../../shared/bot-protocol";
import { agentDir as resolveAgentDir } from "../agent-paths";
import { buildSafeTarGz, buildSafeTarGzAsync, type SafeTarEntry } from "../bot-host/safe-tar";

export interface AgentSeedFile {
	name: string;
	content: Buffer;
	executable?: boolean;
}

export interface SqliteSchemaStatement {
	all(...params: unknown[]): unknown[];
	get(...params: unknown[]): unknown;
	run(...params: unknown[]): unknown;
}

export interface SqliteSchemaDb {
	prepare(sql: string): SqliteSchemaStatement;
	exec(sql: string): unknown;
}

const MAX_MODELS_YML_BYTES = 256 * 1024;
const MAX_AUTH_JSON_BYTES = 512 * 1024;
const MAX_AGENT_DB_BYTES = 2 * 1024 * 1024;
const MAX_MCP_JSON_BYTES = 512 * 1024;
const MAX_CONFIG_YML_BYTES = 128 * 1024;
const MAX_SKILL_FILE_BYTES = 256 * 1024;
const MAX_SEEDED_SKILL_FILES = 200;
const MAX_PLUGIN_FILE_BYTES = 512 * 1024;
const MAX_PLUGIN_TOTAL_BYTES = 8 * 1024 * 1024;
const MAX_PLUGIN_FILES = 600;
const SKIPPED_SEED_DIRS = new Set([".git", "node_modules", "tests", ".changeset", "__pycache__", ".venv", "venv"]);
const SKIPPED_SEED_FILES = new Set([".DS_Store", "Thumbs.db"]);
const SAFE_PLUGIN_DIR_RE = /^[a-zA-Z0-9._-]+$/;
const ENV_PLACEHOLDER_GLOBAL_RE = /\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/g;
const SAFE_PLACEHOLDER_REMAINDER_RE = /^(?:(?:Bearer|Basic|Token|ApiKey|Bot)\s+)?[\s:=,/-]*$/i;

function isEnvVarReference(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed) return false;
	const matches = trimmed.match(ENV_PLACEHOLDER_GLOBAL_RE);
	if (!matches || matches.length === 0) return false;
	const remainder = trimmed.replace(ENV_PLACEHOLDER_GLOBAL_RE, "");
	return SAFE_PLACEHOLDER_REMAINDER_RE.test(remainder);
}

function sanitizeConfigValue(value: unknown): unknown {
	if (typeof value === "string") {
		if (isEnvVarReference(value)) return value;
		return redactBotSecrets(value);
	}
	if (Array.isArray(value)) {
		return value.map(item => sanitizeConfigValue(item));
	}
	if (value && typeof value === "object") {
		const source = value as Record<string, unknown>;
		const entries = Object.entries(source);
		const out: Record<string, unknown> = {};
		for (const [k, v] of entries) {
			if (typeof v === "string") {
				if (isEnvVarReference(v)) {
					out[k] = v;
					continue;
				}
				if (isSensitiveSecretKey(k)) {
					continue;
				}
				out[k] = redactBotSecrets(v);
				continue;
			}
			if (typeof v === "number" || typeof v === "boolean" || v === null) {
				out[k] = v;
				continue;
			}
			if (Array.isArray(v)) {
				out[k] = v.map(item => sanitizeConfigValue(item));
				continue;
			}
			if (v && typeof v === "object") {
				const rawChildKeys = Object.keys(v as Record<string, unknown>);
				const cleanedChild = sanitizeConfigValue(v) as Record<string, unknown>;
				// Omit containers that became empty only because every nested field was a stripped secret.
				if (rawChildKeys.length > 0 && Object.keys(cleanedChild).length === 0) {
					continue;
				}
				out[k] = cleanedChild;
			}
		}
		return out;
	}
	return value;
}

export function sanitizePortableConfigYaml(rawYaml: string): string | null {
	try {
		const parsed = parseYaml(rawYaml);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const cleaned = sanitizeConfigValue(parsed);
		if (!cleaned || typeof cleaned !== "object" || Object.keys(cleaned as Record<string, unknown>).length === 0) {
			return null;
		}
		return stringifyYaml(cleaned);
	} catch {
		return null;
	}
}

async function collectDirectorySeedFiles(
	absDir: string,
	tarPrefix: string,
	limits: { maxFileBytes: number; maxTotalBytes: number; maxFiles: number; skipDirs?: Set<string> },
	state: { totalBytes: number; fileCount: number },
): Promise<AgentSeedFile[]> {
	const results: AgentSeedFile[] = [];
	const skipDirs = limits.skipDirs ?? SKIPPED_SEED_DIRS;
	const walk = async (curAbs: string, curRel: string) => {
		if (state.fileCount >= limits.maxFiles || state.totalBytes >= limits.maxTotalBytes) return;
		let entries: Array<{
			name: string;
			isDirectory: () => boolean;
			isFile: () => boolean;
			isSymbolicLink: () => boolean;
		}>;
		try {
			entries = await fs.readdir(curAbs, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (state.fileCount >= limits.maxFiles || state.totalBytes >= limits.maxTotalBytes) break;
			if (entry.isSymbolicLink()) continue;
			if (entry.name.includes("\0") || entry.name.includes("\n") || entry.name.includes("\r")) continue;
			const fullPath = path.join(curAbs, entry.name);
			const nextRel = curRel ? `${curRel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (skipDirs.has(entry.name)) continue;
				await walk(fullPath, nextRel);
			} else if (entry.isFile()) {
				if (SKIPPED_SEED_FILES.has(entry.name)) continue;
				try {
					const [st, raw] = await Promise.all([fs.stat(fullPath), fs.readFile(fullPath)]);
					if (raw.byteLength === 0 || raw.byteLength > limits.maxFileBytes) continue;
					if (state.totalBytes + raw.byteLength > limits.maxTotalBytes) continue;
					state.totalBytes += raw.byteLength;
					state.fileCount += 1;
					const executable = (st.mode & 0o111) !== 0;
					results.push({
						name: `${tarPrefix}/${nextRel}`,
						content: raw,
						...(executable ? { executable: true } : {}),
					});
				} catch {
					// skip unreadable file
				}
			}
		}
	};
	await walk(absDir, "");
	return results;
}

async function collectSkillSeedFiles(agentDir: string, folder: "skills" | "managed-skills"): Promise<AgentSeedFile[]> {
	const results: AgentSeedFile[] = [];
	const root = path.join(agentDir, folder);
	const state = { totalBytes: 0, fileCount: 0 };
	try {
		const entries = await fs.readdir(root, { withFileTypes: true });
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (state.fileCount >= MAX_SEEDED_SKILL_FILES) break;
			if (
				!entry.isDirectory() ||
				entry.isSymbolicLink() ||
				entry.name.startsWith(".") ||
				!SAFE_PLUGIN_DIR_RE.test(entry.name)
			) {
				continue;
			}
			const skillDir = path.join(root, entry.name);
			const files = await collectDirectorySeedFiles(
				skillDir,
				`${folder}/${entry.name}`,
				{
					maxFileBytes: MAX_SKILL_FILE_BYTES,
					maxTotalBytes: 2 * 1024 * 1024,
					maxFiles: MAX_SEEDED_SKILL_FILES,
				},
				state,
			);
			results.push(...files);
		}
	} catch {
		// folder is optional
	}
	return results;
}

/**
 * Collect user-scope installed marketplace plugins (`~/.omp/plugins/installed_plugins.json`,
 * `~/.omp/marketplaces.json`, and portable files under `~/.omp/plugins/cache/plugins/<dir>`)
 * so plugin-provided MCP servers (e.g. `slack:slack`) and skills (e.g. `skill://slack-search`)
 * migrate cleanly to remote hosts with rewritten paths.
 */
async function collectInstalledPluginSeedFiles(agentDir: string, warnings?: string[]): Promise<AgentSeedFile[]> {
	const ompRoot = path.dirname(path.resolve(agentDir));
	const pluginsRoot = path.join(ompRoot, "plugins");
	const pluginCacheRoot = path.join(pluginsRoot, "cache", "plugins");
	const marketplaceCacheRoot = path.join(pluginsRoot, "cache", "marketplaces");
	const results: AgentSeedFile[] = [];
	const state = { totalBytes: 0, fileCount: 0 };

	// 1. Installed user-scope marketplace plugins + their cached plugin trees
	try {
		const rawInstalled = await fs.readFile(path.join(pluginsRoot, "installed_plugins.json"), "utf8");
		const parsed = JSON.parse(rawInstalled) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const root = parsed as Record<string, unknown>;
			const pluginsMap = root.plugins;
			if (pluginsMap && typeof pluginsMap === "object" && !Array.isArray(pluginsMap)) {
				const portablePlugins: Record<string, unknown[]> = {};
				const cacheDirsToPack = new Set<string>();
				for (const [pluginKey, rawEntries] of Object.entries(pluginsMap as Record<string, unknown>)) {
					if (!Array.isArray(rawEntries)) continue;
					const keptEntries: Record<string, unknown>[] = [];
					for (const item of rawEntries) {
						if (!item || typeof item !== "object" || Array.isArray(item)) continue;
						const rec = item as Record<string, unknown>;
						if (rec.scope !== undefined && rec.scope !== "user") continue;
						const installPath = typeof rec.installPath === "string" ? rec.installPath.trim() : "";
						if (!installPath) continue;
						const relFromCache = path.relative(pluginCacheRoot, path.resolve(installPath));
						if (
							!relFromCache ||
							relFromCache.startsWith("..") ||
							path.isAbsolute(relFromCache) ||
							relFromCache.includes("/") ||
							relFromCache.includes("\\") ||
							!SAFE_PLUGIN_DIR_RE.test(relFromCache)
						) {
							continue;
						}
						cacheDirsToPack.add(relFromCache);
						keptEntries.push({
							...rec,
							scope: "user",
							installPath: `plugins/cache/plugins/${relFromCache}`,
						});
					}
					if (keptEntries.length > 0) {
						portablePlugins[pluginKey] = keptEntries;
					}
				}
				if (Object.keys(portablePlugins).length > 0) {
					const portableJson = `${JSON.stringify(
						{ version: typeof root.version === "number" ? root.version : 2, plugins: portablePlugins },
						null,
						2,
					)}\n`;
					results.push({
						name: "omp-plugins/installed_plugins.json",
						content: Buffer.from(portableJson, "utf8"),
					});
					for (const dirName of [...cacheDirsToPack].sort()) {
						const pluginAbsDir = path.join(pluginCacheRoot, dirName);
						if (warnings) {
							try {
								const pkgRaw = await fs.readFile(path.join(pluginAbsDir, "package.json"), "utf8");
								const pkg = JSON.parse(pkgRaw) as { dependencies?: Record<string, unknown> };
								const hasDeps =
									pkg.dependencies &&
									typeof pkg.dependencies === "object" &&
									Object.keys(pkg.dependencies).length > 0;
								if (hasDeps) {
									const hasNodeModules = await fs
										.stat(path.join(pluginAbsDir, "node_modules"))
										.then(s => s.isDirectory())
										.catch(() => false);
									if (hasNodeModules) {
										warnings.push(
											`Plugin "${dirName}" has npm dependencies whose node_modules/ were skipped; reinstall or run bun install on the remote host if needed.`,
										);
									}
								}
							} catch {
								// package.json is optional
							}
						}
						const files = await collectDirectorySeedFiles(
							pluginAbsDir,
							`omp-plugins/cache/plugins/${dirName}`,
							{
								maxFileBytes: MAX_PLUGIN_FILE_BYTES,
								maxTotalBytes: MAX_PLUGIN_TOTAL_BYTES,
								maxFiles: MAX_PLUGIN_FILES,
							},
							state,
						);
						results.push(...files);
					}
				}
			}
		}
	} catch {
		// installed_plugins.json is optional
	}

	// 2. Marketplaces registry + cached marketplace.json catalogs
	try {
		const rawMarketplaces = await fs.readFile(path.join(ompRoot, "marketplaces.json"), "utf8");
		const parsed = JSON.parse(rawMarketplaces) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const root = parsed as Record<string, unknown>;
			if (Array.isArray(root.marketplaces) && root.marketplaces.length > 0) {
				const portableList: Record<string, unknown>[] = [];
				for (const item of root.marketplaces) {
					if (!item || typeof item !== "object" || Array.isArray(item)) continue;
					const rec = { ...(item as Record<string, unknown>) };
					const name = typeof rec.name === "string" ? rec.name.trim() : "";
					if (!name || !SAFE_PLUGIN_DIR_RE.test(name)) continue;
					rec.catalogPath = `plugins/cache/marketplaces/${name}/marketplace.json`;
					portableList.push(rec);
					try {
						const catalogBytes = await fs.readFile(path.join(marketplaceCacheRoot, name, "marketplace.json"));
						if (catalogBytes.byteLength > 0 && catalogBytes.byteLength <= MAX_PLUGIN_FILE_BYTES) {
							results.push({
								name: `omp-plugins/cache/marketplaces/${name}/marketplace.json`,
								content: catalogBytes,
							});
						}
					} catch {
						// cached catalog json is optional
					}
				}
				if (portableList.length > 0) {
					const portableJson = `${JSON.stringify(
						{ version: typeof root.version === "number" ? root.version : 1, marketplaces: portableList },
						null,
						2,
					)}\n`;
					results.push({
						name: "omp-plugins/marketplaces.json",
						content: Buffer.from(portableJson, "utf8"),
					});
				}
			}
		}
	} catch {
		// marketplaces.json is optional
	}

	return results;
}

const HOST_SPECIFIC_STDIO_PATH_RE =
	/^(?:\/Users\/|\/home\/|\/opt\/homebrew\/|\/Applications\/|\/Library\/|[A-Za-z]:[/\\]|\\\\)/;

function stripLiteralSecretsFromRecord(rec: Record<string, unknown>): Record<string, unknown> {
	const cleaned: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(rec)) {
		if (typeof v === "string") {
			if (isSensitiveSecretKey(k) && !isEnvVarReference(v)) continue;
			cleaned[k] = v;
		} else if (v !== undefined) {
			cleaned[k] = v;
		}
	}
	return cleaned;
}

/**
 * Filter host-specific absolute-path stdio MCP entries (e.g. `/Users/...`, `/opt/homebrew/...`, `C:\...`).
 * Strips plaintext literal secrets (preserving `${ENV_VAR}` references) by default; pass
 * `{ includeSecrets: true }` during explicit user-triggered migration so authenticated HTTP/SSE
 * MCP servers (e.g. `norn-m`, `exa`) keep their headers/tokens on the remote host.
 */
export function sanitizePortableMcpJson(rawJson: string, options?: { includeSecrets?: boolean }): string | null {
	const includeSecrets = options?.includeSecrets === true;
	try {
		const parsed = JSON.parse(rawJson) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const root = parsed as Record<string, unknown>;
		const servers = root.mcpServers;
		if (!servers || typeof servers !== "object" || Array.isArray(servers)) return null;
		const kept: Record<string, unknown> = {};
		for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
			const rec = { ...(entry as Record<string, unknown>) };
			const command = typeof rec.command === "string" ? rec.command.trim() : "";
			const hasUrl = typeof rec.url === "string" && rec.url.trim().length > 0;
			if (!hasUrl && command && HOST_SPECIFIC_STDIO_PATH_RE.test(command)) {
				continue;
			}
			const args = Array.isArray(rec.args) ? rec.args : [];
			const hasHostSpecificArg =
				!hasUrl && args.some(arg => typeof arg === "string" && HOST_SPECIFIC_STDIO_PATH_RE.test(arg.trim()));
			if (hasHostSpecificArg) continue;
			if (!hasUrl && typeof rec.cwd === "string" && HOST_SPECIFIC_STDIO_PATH_RE.test(rec.cwd.trim())) {
				delete rec.cwd;
			}
			if (!includeSecrets) {
				if (rec.headers && typeof rec.headers === "object" && !Array.isArray(rec.headers)) {
					const cleanHeaders = stripLiteralSecretsFromRecord(rec.headers as Record<string, unknown>);
					if (Object.keys(cleanHeaders).length > 0) rec.headers = cleanHeaders;
					else delete rec.headers;
				}
				if (rec.env && typeof rec.env === "object" && !Array.isArray(rec.env)) {
					const cleanEnv = stripLiteralSecretsFromRecord(rec.env as Record<string, unknown>);
					if (Object.keys(cleanEnv).length > 0) rec.env = cleanEnv;
					else delete rec.env;
				}
				if (typeof rec.url === "string" && rec.url.trim() && !isEnvVarReference(rec.url)) {
					try {
						const parsedUrl = new URL(rec.url.trim());
						if (parsedUrl.username || parsedUrl.password) {
							parsedUrl.username = "";
							parsedUrl.password = "";
							rec.url = parsedUrl.toString();
						}
					} catch {
						// keep non-URL or templated string as-is
					}
				}
				for (const authKey of ["oauth", "auth"] as const) {
					const rawAuth = rec[authKey];
					if (rawAuth && typeof rawAuth === "object" && !Array.isArray(rawAuth)) {
						const cleanAuth = stripLiteralSecretsFromRecord(rawAuth as Record<string, unknown>);
						if (Object.keys(cleanAuth).length > 0) rec[authKey] = cleanAuth;
						else delete rec[authKey];
					}
				}
			}
			kept[name] = rec;
		}
		if (Object.keys(kept).length === 0) return null;
		return `${JSON.stringify({ ...root, mcpServers: kept }, null, 2)}\n`;
	} catch {
		return null;
	}
}

function escapeSqlString(value: string): string {
	return value.replaceAll("'", "''");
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

/**
 * Inspect `agent.db` schema tables and repair missing/under-reported `schema_version` rows
 * matching `packages/coding-agent/src/session/agent-storage.ts` (v7/v8 `frecency` columns).
 */
export function ensureAgentDbSchemaVersion(db: SqliteSchemaDb): number {
	const cmdCols = getTableColumns(db, "command_usage");
	const hintCols = getTableColumns(db, "hint_usage");
	const hasAllV8 = (cols: Set<string>) =>
		cols.has("frecency") && cols.has("frecency_at") && cols.has("frecency_count");
	const hasAnyFrecency = (cols: Set<string>) =>
		cols.has("frecency") || cols.has("frecency_at") || cols.has("frecency_count");

	let inferredVersion = 0;
	if (hasAllV8(cmdCols) && hasAllV8(hintCols)) {
		inferredVersion = 8;
	} else if (hasAnyFrecency(cmdCols) || hasAnyFrecency(hintCols)) {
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

/**
 * Export a minimal, single-file SQLite snapshot of local `agent.db` containing only
 * active, unsealed `auth_credentials` (and auth metadata + `schema_version`) using in-process
 * `node:sqlite` (zero external `sqlite3` CLI dependency across macOS/Windows/Linux).
 */
export async function exportPrunedAuthDbDetailed(sourceDbPath: string): Promise<{
	bytes: Buffer | null;
	skippedSealedProviders: string[];
	credentialProviders?: string[];
	canonicalFingerprint: string;
}> {
	let tempDir: string | null = null;
	let sourceDb: DatabaseSync | null = null;
	let snapshotDb: DatabaseSync | null = null;
	const skippedSealedProviders: string[] = [];
	try {
		try {
			await fs.access(sourceDbPath);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				return { bytes: null, skippedSealedProviders, credentialProviders: [], canonicalFingerprint: "" };
			}
			return { bytes: null, skippedSealedProviders, canonicalFingerprint: "" };
		}
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-agent-seed-"));
		const snapshotPath = path.join(tempDir, "agent.db");

		sourceDb = new DatabaseSync(sourceDbPath, { open: true, readOnly: true });
		sourceDb.exec("PRAGMA busy_timeout = 5000;");
		sourceDb.exec(`VACUUM INTO '${escapeSqlString(snapshotPath)}';`);
		sourceDb.close();
		sourceDb = null;

		snapshotDb = new DatabaseSync(snapshotPath);
		snapshotDb.exec("PRAGMA busy_timeout = 5000;");
		const tables = snapshotDb
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'auth_%' AND name != 'sqlite_sequence' AND name != 'schema_version';",
			)
			.all() as Array<{ name: string }>;

		const hasAuthCreds = snapshotDb
			.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='auth_credentials';")
			.get() as { name: string } | undefined;
		if (!hasAuthCreds) {
			return { bytes: null, skippedSealedProviders, credentialProviders: [], canonicalFingerprint: "" };
		}

		const authCols = getTableColumns(snapshotDb, "auth_credentials");
		if (authCols.has("salt")) {
			const sealedCond = authCols.has("disabled_cause")
				? "salt IS NOT NULL AND disabled_cause IS NULL"
				: "salt IS NOT NULL";
			const sealedRows = snapshotDb
				.prepare(`SELECT DISTINCT provider FROM auth_credentials WHERE ${sealedCond};`)
				.all() as Array<{ provider?: string }>;
			for (const row of sealedRows) {
				if (typeof row.provider === "string" && row.provider.trim()) {
					skippedSealedProviders.push(row.provider.trim());
				}
			}
		}
		const pruneConds: string[] = [];
		if (authCols.has("disabled_cause")) pruneConds.push("disabled_cause IS NOT NULL");
		if (authCols.has("salt")) pruneConds.push("salt IS NOT NULL");
		if (pruneConds.length > 0) {
			snapshotDb.exec(`DELETE FROM auth_credentials WHERE ${pruneConds.join(" OR ")};`);
		}
		for (const row of tables) {
			if (row.name) {
				snapshotDb.exec(`DELETE FROM "${escapeSqlIdent(row.name)}";`);
			}
		}
		ensureAgentDbSchemaVersion(snapshotDb);
		snapshotDb.exec("VACUUM;");

		const activeProviderRows = authCols.has("provider")
			? (snapshotDb
					.prepare("SELECT DISTINCT provider FROM auth_credentials WHERE provider IS NOT NULL;")
					.all() as Array<{ provider?: string }>)
			: [];
		const credentialProviders = [
			...new Set(
				activeProviderRows
					.map(row => (typeof row.provider === "string" ? row.provider.trim() : ""))
					.filter(Boolean),
			),
		].sort();

		const fpCols = ["provider", "credential_type", "identity_key", "data", "updated_at"].filter(c => authCols.has(c));
		const orderByCols = fpCols.map(c => `COALESCE("${escapeSqlIdent(c)}", '')`).join(", ");
		const fpRows =
			fpCols.length > 0
				? (snapshotDb
						.prepare(
							`SELECT ${fpCols.map(c => `"${escapeSqlIdent(c)}"`).join(", ")} FROM auth_credentials ORDER BY ${orderByCols};`,
						)
						.all() as Array<Record<string, unknown>>)
				: [];
		const canonicalFingerprint = JSON.stringify(fpRows);

		const countRow = snapshotDb.prepare("SELECT COUNT(*) AS cnt FROM auth_credentials;").get() as
			| { cnt?: number }
			| undefined;
		const activeCount = Number(countRow?.cnt ?? 0);
		snapshotDb.close();
		snapshotDb = null;

		if (!Number.isFinite(activeCount) || activeCount <= 0) {
			return { bytes: null, skippedSealedProviders, credentialProviders: [], canonicalFingerprint: "" };
		}

		const content = await fs.readFile(snapshotPath);
		if (content.byteLength === 0 || content.byteLength > MAX_AGENT_DB_BYTES) {
			return { bytes: null, skippedSealedProviders, canonicalFingerprint: "" };
		}
		return { bytes: content, skippedSealedProviders, credentialProviders, canonicalFingerprint };
	} catch {
		return { bytes: null, skippedSealedProviders, canonicalFingerprint: "" };
	} finally {
		try {
			sourceDb?.close();
		} catch {
			// ignore
		}
		try {
			snapshotDb?.close();
		} catch {
			// ignore
		}
		if (tempDir) {
			await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
		}
	}
}

export async function exportPrunedAuthDb(sourceDbPath: string): Promise<Buffer | null> {
	return (await exportPrunedAuthDbDetailed(sourceDbPath)).bytes;
}

export interface LocalAgentSeedOptions {
	includeMcpSecrets?: boolean;
	includePlugins?: boolean;
}

export async function collectLocalAgentSeedFilesDetailed(
	agentDir = resolveAgentDir(),
	options?: LocalAgentSeedOptions,
): Promise<{ files: AgentSeedFile[]; warnings: string[]; skippedSealedProviders: string[] }> {
	const files: AgentSeedFile[] = [];
	const warnings: string[] = [];

	const { bytes: prunedDb, skippedSealedProviders } = await exportPrunedAuthDbDetailed(
		path.join(agentDir, "agent.db"),
	);
	if (prunedDb) {
		files.push({ name: "agent.db", content: prunedDb });
	}
	if (skippedSealedProviders.length > 0) {
		warnings.push(
			`Machine-sealed credentials were not copied for provider(s): ${skippedSealedProviders.join(", ")}. Re-authenticate them on the remote host if needed.`,
		);
	}

	const loadedModels: Array<{ filename: "models.yml" | "models.yaml"; content: Buffer }> = [];
	for (const filename of ["models.yml", "models.yaml"] as const) {
		try {
			const rawModels = await fs.readFile(path.join(agentDir, filename));
			if (rawModels.byteLength > 0 && rawModels.byteLength <= MAX_MODELS_YML_BYTES) {
				loadedModels.push({ filename, content: rawModels });
			}
		} catch {
			// models.yml / models.yaml are optional
		}
	}
	if (loadedModels.length === 1) {
		files.push({ name: "models.yml", content: loadedModels[0]!.content });
	} else if (loadedModels.length === 2) {
		// Merge models.yaml underneath models.yml so custom providers in either file are preserved.
		let mergedContent = loadedModels[0]!.content;
		try {
			const primaryDoc = parseYaml(loadedModels[0]!.content.toString("utf8")) as unknown;
			const secondaryDoc = parseYaml(loadedModels[1]!.content.toString("utf8")) as unknown;
			if (
				primaryDoc &&
				typeof primaryDoc === "object" &&
				!Array.isArray(primaryDoc) &&
				secondaryDoc &&
				typeof secondaryDoc === "object" &&
				!Array.isArray(secondaryDoc)
			) {
				const primaryRec = primaryDoc as Record<string, unknown>;
				const secondaryRec = secondaryDoc as Record<string, unknown>;
				const primaryProviders =
					primaryRec.providers && typeof primaryRec.providers === "object" && !Array.isArray(primaryRec.providers)
						? (primaryRec.providers as Record<string, unknown>)
						: {};
				const secondaryProviders =
					secondaryRec.providers &&
					typeof secondaryRec.providers === "object" &&
					!Array.isArray(secondaryRec.providers)
						? (secondaryRec.providers as Record<string, unknown>)
						: {};
				const mergedDoc = {
					...secondaryRec,
					...primaryRec,
					providers: { ...secondaryProviders, ...primaryProviders },
				};
				const serialized = stringifyYaml(mergedDoc);
				if (Buffer.byteLength(serialized, "utf8") <= MAX_MODELS_YML_BYTES) {
					mergedContent = Buffer.from(serialized, "utf8");
				}
			}
		} catch {
			// Keep models.yml verbatim on YAML parse failure
		}
		files.push({ name: "models.yml", content: mergedContent });
	}

	try {
		const rawAuth = await fs.readFile(path.join(agentDir, "auth.json"));
		if (rawAuth.byteLength > 0 && rawAuth.byteLength <= MAX_AUTH_JSON_BYTES) {
			files.push({ name: "auth.json", content: rawAuth });
		}
	} catch {
		// legacy auth.json is optional
	}

	// ECO-1: Portable ecosystem sync (filtered mcp.json, non-secret config.yml, skills/, managed-skills/, optional plugins/).
	try {
		const rawMcp = await fs.readFile(path.join(agentDir, "mcp.json"), "utf8");
		if (Buffer.byteLength(rawMcp, "utf8") > 0 && Buffer.byteLength(rawMcp, "utf8") <= MAX_MCP_JSON_BYTES) {
			const sanitizedMcp = sanitizePortableMcpJson(rawMcp, { includeSecrets: options?.includeMcpSecrets === true });
			if (sanitizedMcp) {
				files.push({ name: "mcp.json", content: Buffer.from(sanitizedMcp, "utf8") });
			}
		}
	} catch {
		// mcp.json is optional
	}

	try {
		const rawConfig = await fs.readFile(path.join(agentDir, "config.yml"), "utf8");
		if (rawConfig.length > 0 && rawConfig.length <= MAX_CONFIG_YML_BYTES) {
			const sanitized = sanitizePortableConfigYaml(rawConfig);
			if (sanitized) {
				files.push({ name: "config.yml", content: Buffer.from(sanitized, "utf8") });
			}
		}
	} catch {
		// config.yml is optional
	}

	const [userSkills, managedSkills, pluginFiles] = await Promise.all([
		collectSkillSeedFiles(agentDir, "skills"),
		collectSkillSeedFiles(agentDir, "managed-skills"),
		options?.includePlugins ? collectInstalledPluginSeedFiles(agentDir, warnings) : Promise.resolve([]),
	]);
	for (const skill of [...userSkills, ...managedSkills].slice(0, MAX_SEEDED_SKILL_FILES)) {
		files.push(skill);
	}
	for (const pf of pluginFiles) {
		files.push(pf);
	}

	return { files, warnings, skippedSealedProviders };
}

export async function collectLocalAgentSeedFiles(
	agentDir = resolveAgentDir(),
	options?: LocalAgentSeedOptions,
): Promise<AgentSeedFile[]> {
	return (await collectLocalAgentSeedFilesDetailed(agentDir, options)).files;
}

function toSeedSafeTarEntries(files: readonly AgentSeedFile[]): SafeTarEntry[] {
	return files.map(file => ({
		path: file.name,
		kind: "file",
		mode: file.executable ? 0o700 : 0o600,
		content: new Uint8Array(file.content.buffer, file.content.byteOffset, file.content.byteLength),
	}));
}

/**
 * Pack seed files into a POSIX ustar/PAX `.tar.gz` buffer (supporting long paths > 100 bytes
 * and preserving owner execute bits on skill/plugin scripts).
 */
export function packSeedTarGz(files: readonly AgentSeedFile[]): Buffer {
	return Buffer.from(buildSafeTarGz(toSeedSafeTarEntries(files)));
}

export async function packSeedTarGzAsync(files: readonly AgentSeedFile[]): Promise<Buffer> {
	return Buffer.from(await buildSafeTarGzAsync(toSeedSafeTarEntries(files)));
}

export async function buildLocalAgentSeedDetailed(
	agentDir = resolveAgentDir(),
	options?: LocalAgentSeedOptions,
): Promise<{ base64: string | null; warnings: string[]; skippedSealedProviders: string[] }> {
	const { files, warnings, skippedSealedProviders } = await collectLocalAgentSeedFilesDetailed(agentDir, options);
	if (files.length === 0) return { base64: null, warnings, skippedSealedProviders };
	return { base64: (await packSeedTarGzAsync(files)).toString("base64"), warnings, skippedSealedProviders };
}

export async function buildLocalAgentSeedTarGzBase64(
	agentDir = resolveAgentDir(),
	options?: LocalAgentSeedOptions,
): Promise<string | null> {
	return (await buildLocalAgentSeedDetailed(agentDir, options)).base64;
}

/**
 * Build a compact, deterministic model + credential seed (`agent.db` + `models.yml` + `auth.json`)
 * for fast automatic & manual sync to remote Bot Hosts without bundling skills/plugins/workspaces.
 */
export async function buildLocalModelAuthSeed(agentDir = resolveAgentDir()): Promise<LocalModelAuthSeedSnapshot> {
	const files: AgentSeedFile[] = [];
	const warnings: string[] = [];
	const hasher = createHash("sha256");

	const {
		bytes: prunedDb,
		skippedSealedProviders,
		credentialProviders,
		canonicalFingerprint,
	} = await exportPrunedAuthDbDetailed(path.join(agentDir, "agent.db"));
	if (prunedDb) {
		files.push({ name: "agent.db", content: prunedDb });
	}
	hasher.update("agent.db\0");
	hasher.update(canonicalFingerprint);
	if (skippedSealedProviders.length > 0) {
		warnings.push(
			`Machine-sealed credentials were not copied for provider(s): ${skippedSealedProviders.join(", ")}. Re-authenticate them on the remote host if needed.`,
		);
	}

	let modelsRaw: Buffer | null = null;
	let customProviders: string[] | undefined;
	let foundModelsFile = false;
	let modelsReadFailed = false;
	for (const filename of ["models.yml", "models.yaml"] as const) {
		let buf: Buffer;
		try {
			buf = await fs.readFile(path.join(agentDir, filename));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") {
				continue;
			}
			modelsReadFailed = true;
			break;
		}
		foundModelsFile = true;
		if (buf.byteLength === 0 || buf.byteLength > MAX_MODELS_YML_BYTES) {
			// Treat 0-byte transient non-atomic writes or oversized files as unreadable (`undefined`), never confirmed-empty (`[]`).
			customProviders = undefined;
			break;
		}
		modelsRaw = buf;
		files.push({ name: "models.yml", content: modelsRaw });
		try {
			const parsed = parseYaml(modelsRaw.toString("utf8")) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const providers = (parsed as { providers?: unknown }).providers;
				if (providers === undefined || providers === null) {
					customProviders = [];
				} else if (typeof providers === "object" && !Array.isArray(providers)) {
					customProviders = [
						...new Set(
							Object.keys(providers as Record<string, unknown>)
								.map(k => k.trim())
								.filter(Boolean),
						),
					].sort();
				} else {
					customProviders = undefined;
				}
			} else {
				customProviders = undefined;
			}
		} catch {
			// YAML parse error -> unreadable (`undefined`), never confirmed-empty (`[]`).
			customProviders = undefined;
		}
		break;
	}
	if (!foundModelsFile && !modelsReadFailed) {
		customProviders = [];
	}
	hasher.update("\0models.yml\0");
	if (modelsRaw) hasher.update(modelsRaw);

	let authRaw: Buffer | null = null;
	let authJsonProviders: string[] | undefined;
	try {
		const buf = await fs.readFile(path.join(agentDir, "auth.json"));
		if (buf.byteLength > 0 && buf.byteLength <= MAX_AUTH_JSON_BYTES) {
			authRaw = buf;
			files.push({ name: "auth.json", content: buf });
			try {
				const parsed = JSON.parse(buf.toString("utf8")) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					authJsonProviders = [
						...new Set(
							Object.keys(parsed as Record<string, unknown>)
								.map(k => k.trim())
								.filter(Boolean),
						),
					].sort();
				} else {
					authJsonProviders = undefined;
				}
			} catch {
				// JSON parse error -> unreadable (`undefined`), never confirmed-empty (`[]`).
				authJsonProviders = undefined;
			}
		} else {
			// 0-byte transient non-atomic write or oversized auth.json -> unreadable (`undefined`).
			authJsonProviders = undefined;
		}
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			authJsonProviders = [];
		} else {
			authJsonProviders = undefined;
		}
	}
	hasher.update("\0auth.json\0");
	if (authRaw) hasher.update(authRaw);

	const hash = hasher.digest("hex");
	const providerSnapshot = {
		...(customProviders !== undefined ? { customProviders } : {}),
		...(credentialProviders !== undefined ? { credentialProviders } : {}),
		...(authJsonProviders !== undefined ? { authJsonProviders } : {}),
	};
	if (files.length === 0) {
		return {
			base64: null,
			hash,
			warnings,
			skippedSealedProviders,
			...providerSnapshot,
		};
	}
	const base64 = (await packSeedTarGzAsync(files)).toString("base64");
	return {
		base64,
		hash,
		warnings,
		skippedSealedProviders,
		...providerSnapshot,
	};
}

async function pruneStaleSeedEntries(
	dir: string,
	relPrefix: string,
	expectedFiles: ReadonlySet<string>,
	expectedDirs: ReadonlySet<string>,
): Promise<void> {
	let dirents: Array<{ name: string; isDirectory: () => boolean; isSymbolicLink: () => boolean }>;
	try {
		dirents = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const dirent of dirents) {
		if (dirent.name === "." || dirent.name === "..") continue;
		const full = path.join(dir, dirent.name);
		const rel = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
		if (dirent.isSymbolicLink()) {
			await fs.rm(full, { force: true }).catch(() => undefined);
			continue;
		}
		if (dirent.isDirectory()) {
			if (!expectedDirs.has(rel)) {
				await fs.rm(full, { recursive: true, force: true }).catch(() => undefined);
			} else {
				await pruneStaleSeedEntries(full, rel, expectedFiles, expectedDirs);
			}
		} else if (!expectedFiles.has(rel)) {
			await fs.rm(full, { force: true }).catch(() => undefined);
		}
	}
}

export async function materializeLocalAgentSeedDir(
	targetDir: string,
	agentDir = resolveAgentDir(),
	options?: LocalAgentSeedOptions,
): Promise<boolean> {
	const files = await collectLocalAgentSeedFiles(agentDir, options);
	const expectedFiles = new Set<string>();
	const expectedDirs = new Set<string>();
	for (const file of files) {
		const parts = file.name.split("/").filter(Boolean);
		if (parts.length === 0) continue;
		expectedFiles.add(parts.join("/"));
		for (let i = 1; i < parts.length; i += 1) {
			expectedDirs.add(parts.slice(0, i).join("/"));
		}
	}
	// Clean stale entries while preserving targetDir's directory inode (important for Docker bind mounts).
	await pruneStaleSeedEntries(targetDir, "", expectedFiles, expectedDirs);
	if (files.length === 0) return false;
	await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
	for (const file of files) {
		const dest = path.join(targetDir, ...file.name.split("/"));
		await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
		const mode = file.executable ? 0o700 : 0o600;
		await fs.writeFile(dest, file.content, { mode });
		await fs.chmod(dest, mode).catch(() => undefined);
	}
	return true;
}
