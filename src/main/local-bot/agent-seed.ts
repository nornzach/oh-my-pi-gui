import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { isSensitiveSecretKey, redactBotSecrets } from "../../shared/bot-core/secrets";
import { agentDir as resolveAgentDir } from "../agent-paths";

export interface AgentSeedFile {
	name: string;
	content: Buffer;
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
const MAX_SKILL_FILE_BYTES = 64 * 1024;
const MAX_SEEDED_SKILLS = 40;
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

async function collectSkillSeedFiles(agentDir: string, folder: "skills" | "managed-skills"): Promise<AgentSeedFile[]> {
	const results: AgentSeedFile[] = [];
	const root = path.join(agentDir, folder);
	try {
		const entries = await fs.readdir(root, { withFileTypes: true });
		for (const entry of entries) {
			if (results.length >= MAX_SEEDED_SKILLS) break;
			if (!entry.isDirectory() || entry.name.startsWith(".") || !/^[a-zA-Z0-9._-]+$/.test(entry.name)) continue;
			const relName = `${folder}/${entry.name}/SKILL.md`;
			if (Buffer.byteLength(relName, "utf8") > 96) continue;
			const skillPath = path.join(root, entry.name, "SKILL.md");
			try {
				const raw = await fs.readFile(skillPath);
				if (raw.byteLength > 0 && raw.byteLength <= MAX_SKILL_FILE_BYTES) {
					results.push({ name: relName, content: raw });
				}
			} catch {
				// skip missing SKILL.md
			}
		}
	} catch {
		// folder is optional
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
 * Filter host-specific absolute-path stdio MCP entries (e.g. `/Users/...`, `/opt/homebrew/...`, `C:\...`)
 * and strip plaintext literal secrets (preserving `${ENV_VAR}` references) while keeping HTTP/SSE and portable stdio servers.
 */
export function sanitizePortableMcpJson(rawJson: string): string | null {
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
export async function exportPrunedAuthDb(sourceDbPath: string): Promise<Buffer | null> {
	let tempDir: string | null = null;
	let sourceDb: DatabaseSync | null = null;
	let snapshotDb: DatabaseSync | null = null;
	try {
		await fs.access(sourceDbPath);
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
		if (!hasAuthCreds) return null;

		const authCols = getTableColumns(snapshotDb, "auth_credentials");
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

		const countRow = snapshotDb.prepare("SELECT COUNT(*) AS cnt FROM auth_credentials;").get() as
			| { cnt?: number }
			| undefined;
		const activeCount = Number(countRow?.cnt ?? 0);
		snapshotDb.close();
		snapshotDb = null;

		if (!Number.isFinite(activeCount) || activeCount <= 0) {
			return null;
		}

		const content = await fs.readFile(snapshotPath);
		if (content.byteLength === 0 || content.byteLength > MAX_AGENT_DB_BYTES) {
			return null;
		}
		return content;
	} catch {
		return null;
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

export async function collectLocalAgentSeedFiles(agentDir = resolveAgentDir()): Promise<AgentSeedFile[]> {
	const files: AgentSeedFile[] = [];

	const prunedDb = await exportPrunedAuthDb(path.join(agentDir, "agent.db"));
	if (prunedDb) {
		files.push({ name: "agent.db", content: prunedDb });
	}

	try {
		const rawModels = await fs.readFile(path.join(agentDir, "models.yml"));
		if (rawModels.byteLength > 0 && rawModels.byteLength <= MAX_MODELS_YML_BYTES) {
			files.push({ name: "models.yml", content: rawModels });
		}
	} catch {
		// models.yml is optional
	}

	try {
		const rawAuth = await fs.readFile(path.join(agentDir, "auth.json"));
		if (rawAuth.byteLength > 0 && rawAuth.byteLength <= MAX_AUTH_JSON_BYTES) {
			files.push({ name: "auth.json", content: rawAuth });
		}
	} catch {
		// legacy auth.json is optional
	}

	// ECO-1: Portable ecosystem sync (filtered mcp.json, non-secret config.yml, skills/, managed-skills/).
	try {
		const rawMcp = await fs.readFile(path.join(agentDir, "mcp.json"), "utf8");
		if (Buffer.byteLength(rawMcp, "utf8") > 0 && Buffer.byteLength(rawMcp, "utf8") <= MAX_MCP_JSON_BYTES) {
			const sanitizedMcp = sanitizePortableMcpJson(rawMcp);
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

	const [userSkills, managedSkills] = await Promise.all([
		collectSkillSeedFiles(agentDir, "skills"),
		collectSkillSeedFiles(agentDir, "managed-skills"),
	]);
	for (const skill of [...userSkills, ...managedSkills].slice(0, MAX_SEEDED_SKILLS)) {
		files.push(skill);
	}

	return files;
}

function writeTarOctal(buf: Buffer, offset: number, length: number, value: number): void {
	const octal = Math.max(0, Math.floor(value)).toString(8);
	const padded = octal.padStart(length - 1, "0").slice(-(length - 1));
	buf.write(padded, offset, length - 1, "ascii");
	buf[offset + length - 1] = 0;
}

/**
 * Pack seed files into a minimal POSIX ustar `.tar.gz` buffer with zero external binaries.
 */
export function packSeedTarGz(files: readonly AgentSeedFile[]): Buffer {
	const chunks: Buffer[] = [];
	const mtime = Math.floor(Date.now() / 1000);

	for (const file of files) {
		const header = Buffer.alloc(512, 0);
		header.write(file.name, 0, 100, "utf8");
		writeTarOctal(header, 100, 8, 0o600);
		writeTarOctal(header, 108, 8, 0);
		writeTarOctal(header, 116, 8, 0);
		writeTarOctal(header, 124, 12, file.content.byteLength);
		writeTarOctal(header, 136, 12, mtime);
		header.fill(0x20, 148, 156); // checksum placeholder spaces
		header[156] = 0x30; // '0' regular file
		header.write("ustar\0", 257, 6, "ascii");
		header.write("00", 263, 2, "ascii");

		let checksum = 0;
		for (let i = 0; i < 512; i += 1) {
			checksum += header[i]!;
		}
		writeTarOctal(header, 148, 7, checksum);
		header[155] = 0x20;

		chunks.push(header);
		chunks.push(file.content);
		const remainder = file.content.byteLength % 512;
		if (remainder !== 0) {
			chunks.push(Buffer.alloc(512 - remainder, 0));
		}
	}

	chunks.push(Buffer.alloc(1024, 0));
	return gzipSync(Buffer.concat(chunks), { level: 9 });
}

export async function buildLocalAgentSeedTarGzBase64(agentDir = resolveAgentDir()): Promise<string | null> {
	const files = await collectLocalAgentSeedFiles(agentDir);
	if (files.length === 0) return null;
	return packSeedTarGz(files).toString("base64");
}

export async function materializeLocalAgentSeedDir(targetDir: string, agentDir = resolveAgentDir()): Promise<boolean> {
	const files = await collectLocalAgentSeedFiles(agentDir);
	if (files.length === 0) return false;
	await fs.mkdir(targetDir, { recursive: true, mode: 0o700 });
	for (const file of files) {
		const dest = path.join(targetDir, ...file.name.split("/"));
		await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
		await fs.writeFile(dest, file.content, { mode: 0o600 });
	}
	return true;
}
