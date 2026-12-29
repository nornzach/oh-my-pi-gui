import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { exportPrunedAuthDb } from "../local-bot/agent-seed";
import {
	ensureAgentDbSchemaVersion,
	mergeAgentDbCredentials,
	mergeAuthJsonStrings,
	mergeModelsYamlStrings,
} from "./agent-seed";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

function createRealV8AgentDb(dbPath: string, options?: { omitSchemaVersionRow?: boolean }): void {
	const db = new Database(dbPath);
	try {
		db.exec(`
			PRAGMA journal_mode=WAL;
			CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
			CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
			CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER NOT NULL);
			CREATE TABLE model_usage (model_key TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL DEFAULT 0);
			CREATE TABLE model_perf (
				model_key TEXT PRIMARY KEY,
				samples REAL NOT NULL DEFAULT 0,
				output_tokens REAL NOT NULL DEFAULT 0,
				gen_ms REAL NOT NULL DEFAULT 0,
				ttft_samples REAL NOT NULL DEFAULT 0,
				ttft_ms REAL NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE command_usage (
				name TEXT PRIMARY KEY,
				count INTEGER NOT NULL DEFAULT 0,
				last_used_at INTEGER NOT NULL DEFAULT 0,
				frecency REAL NOT NULL DEFAULT 0,
				frecency_at INTEGER NOT NULL DEFAULT 0,
				frecency_count INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE hint_usage (
				name TEXT PRIMARY KEY,
				count INTEGER NOT NULL DEFAULT 0,
				last_used_at INTEGER NOT NULL DEFAULT 0,
				frecency REAL NOT NULL DEFAULT 0,
				frecency_at INTEGER NOT NULL DEFAULT 0,
				frecency_count INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE notice_claims (key TEXT PRIMARY KEY, expires_at_ms INTEGER NOT NULL);
			CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				salt TEXT DEFAULT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL DEFAULT 0
			);
			INSERT INTO auth_schema_version VALUES (1, 3);
			INSERT INTO settings (key, value) VALUES ('theme', '"dark"');
			INSERT INTO command_usage (name, count, last_used_at, frecency, frecency_at, frecency_count)
				VALUES ('/help', 3, 1700000000, 3.0, 1700000000, 3);
			INSERT INTO hint_usage (name, count, last_used_at, frecency, frecency_at, frecency_count)
				VALUES ('tab', 2, 1700000000, 2.0, 1700000000, 2);
			INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at)
				VALUES ('anthropic', 'oauth', '{"type":"oauth","access":"fresh-tok","email":"alice@example.com","expires":9000}', 'email:alice@example.com', 100, 200);
		`);
		if (!options?.omitSchemaVersionRow) {
			db.exec("INSERT INTO schema_version(version) VALUES (8);");
		}
	} finally {
		db.close();
	}
}

/**
 * Mirrors `AgentStorage.#applySchema` migration gate from
 * `packages/coding-agent/src/session/agent-storage.ts` lines 480-550:
 * fails with `SQLiteError: duplicate column name: frecency` if schemaVersion < 7
 * on a DB that already has `command_usage.frecency` / `hint_usage.frecency`.
 */
function simulateAgentStorageBootMigration(dbPath: string): number {
	const db = new Database(dbPath);
	try {
		const row = db.query("SELECT version FROM schema_version ORDER BY version DESC LIMIT 1").get() as {
			version?: number;
		} | null;
		const schemaVersion = typeof row?.version === "number" ? row.version : 0;
		if (schemaVersion < 7) {
			for (const table of ["command_usage", "hint_usage"]) {
				db.exec(`ALTER TABLE ${table} ADD COLUMN frecency REAL NOT NULL DEFAULT 0`);
				db.exec(`ALTER TABLE ${table} ADD COLUMN frecency_at INTEGER NOT NULL DEFAULT 0`);
				db.exec(`ALTER TABLE ${table} ADD COLUMN frecency_count INTEGER NOT NULL DEFAULT 0`);
			}
			db.query("INSERT OR REPLACE INTO schema_version(version) VALUES (8)").run();
		} else if (schemaVersion < 8) {
			for (const table of ["command_usage", "hint_usage"]) {
				const cols = new Set(
					(db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name),
				);
				for (const [col, ddl] of [
					["frecency", "REAL NOT NULL DEFAULT 0"],
					["frecency_at", "INTEGER NOT NULL DEFAULT 0"],
					["frecency_count", "INTEGER NOT NULL DEFAULT 0"],
				] as const) {
					if (!cols.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
				}
			}
			db.query("INSERT OR REPLACE INTO schema_version(version) VALUES (8)").run();
		}
		const after = db.query("SELECT MAX(version) AS version FROM schema_version").get() as { version: number };
		return after.version;
	} finally {
		db.close();
	}
}

describe("bot-host agent-seed helpers", () => {
	test("exportPrunedAuthDb preserves schema_version=8 and passes AgentStorage boot without duplicate frecency error", async () => {
		const dir = await makeTempDir("omp-v8-export-");
		const srcPath = path.join(dir, "src-agent.db");
		createRealV8AgentDb(srcPath);

		const prunedBytes = await exportPrunedAuthDb(srcPath);
		expect(prunedBytes).not.toBeNull();

		const dstPath = path.join(dir, "exported-agent.db");
		await fs.writeFile(dstPath, prunedBytes!);

		const verifyDb = new Database(dstPath, { readonly: true });
		try {
			const ver = verifyDb.query("SELECT MAX(version) AS version FROM schema_version").get() as { version: number };
			expect(ver.version).toBe(8);
			const cmdCount = verifyDb.query("SELECT COUNT(*) AS cnt FROM command_usage").get() as { cnt: number };
			expect(cmdCount.cnt).toBe(0);
			const settingsCount = verifyDb.query("SELECT COUNT(*) AS cnt FROM settings").get() as { cnt: number };
			expect(settingsCount.cnt).toBe(0);
			const creds = verifyDb.query("SELECT provider FROM auth_credentials").all() as Array<{ provider: string }>;
			expect(creds).toEqual([{ provider: "anthropic" }]);
		} finally {
			verifyDb.close();
		}

		// Must pass AgentStorage migration without throwing duplicate column name: frecency.
		expect(simulateAgentStorageBootMigration(dstPath)).toBe(8);
	});

	test("ensureAgentDbSchemaVersion self-heals corrupted v8 DBs, repairs partial v7 DBs, and respects minimal/v9 DBs", async () => {
		const dir = await makeTempDir("omp-v8-heal-");

		// 1. Corrupted v8 DB (empty schema_version) -> healed to 8.
		const brokenV8Path = path.join(dir, "broken-v8.db");
		createRealV8AgentDb(brokenV8Path, { omitSchemaVersionRow: true });
		expect(() => simulateAgentStorageBootMigration(brokenV8Path)).toThrow(/duplicate column name/i);
		const brokenDb = new Database(brokenV8Path);
		try {
			expect(ensureAgentDbSchemaVersion(brokenDb)).toBe(8);
		} finally {
			brokenDb.close();
		}
		expect(simulateAgentStorageBootMigration(brokenV8Path)).toBe(8);

		// 2. Partial v7 DB (only frecency, missing frecency_at & frecency_count) -> repaired to 7 so AgentStorage runs column-wise repair.
		const partialV7Path = path.join(dir, "partial-v7.db");
		const v7Db = new Database(partialV7Path);
		v7Db.exec(`
			CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
			CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0, frecency REAL NOT NULL DEFAULT 0);
			CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0);
		`);
		expect(ensureAgentDbSchemaVersion(v7Db)).toBe(7);
		v7Db.close();
		expect(simulateAgentStorageBootMigration(partialV7Path)).toBe(8);

		// 3. Minimal DB without usage tables -> must NOT fabricate v8.
		const minimalDb = new Database(":memory:");
		minimalDb.exec(
			"CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY, provider TEXT, credential_type TEXT, data TEXT);",
		);
		expect(ensureAgentDbSchemaVersion(minimalDb)).toBe(0);
		minimalDb.close();

		// 4. Future v9 DB -> must NOT downgrade.
		const futureDb = new Database(":memory:");
		futureDb.exec(`
			CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
			INSERT INTO schema_version(version) VALUES (9);
			CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INT, last_used_at INT, frecency REAL, frecency_at INT, frecency_count INT);
			CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INT, last_used_at INT, frecency REAL, frecency_at INT, frecency_count INT);
		`);
		expect(ensureAgentDbSchemaVersion(futureDb)).toBe(9);
		futureDb.close();
	});

	test("mergeAgentDbCredentials refreshes stale OAuth tokens, merges extra accounts, supports dynamic columns, and heals target schema_version", async () => {
		const dir = await makeTempDir("omp-cred-merge-");
		const targetPath = path.join(dir, "target.db");
		const seedPath = path.join(dir, "seed.db");

		// Target DB has corrupted empty schema_version + stale OAuth account + remote-only provider + anonymous api_key.
		createRealV8AgentDb(targetPath, { omitSchemaVersionRow: true });
		const targetInit = new Database(targetPath);
		targetInit.exec("DELETE FROM auth_credentials;");
		targetInit
			.query(
				"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(
				"anthropic",
				"oauth",
				'{"type":"oauth","access":"stale-tok","email":"alice@example.com","expires":1000}',
				"email:alice@example.com",
				10,
				50,
			);
		targetInit
			.query(
				"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run("remote-only", "api_key", '{"type":"api_key","key":"keep-me"}', null, 10, 50);
		targetInit
			.query(
				"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run("openai", "api_key", '{"type":"api_key","key":"remote-openai-key"}', null, 10, 50);
		targetInit.close();

		// Seed DB has refreshed alice OAuth, second bob OAuth on same provider, new deepseek, and an anonymous openai api_key.
		const seedInit = new Database(seedPath);
		seedInit.exec(`
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				salt TEXT DEFAULT NULL
			);
		`);
		const insertSeed = seedInit.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		insertSeed.run(
			"anthropic",
			"oauth",
			'{"type":"oauth","access":"refreshed-tok","email":"alice@example.com","expires":9000}',
			"email:alice@example.com",
			10,
			200,
		);
		insertSeed.run(
			"anthropic",
			"oauth",
			'{"type":"oauth","access":"bob-tok","email":"bob@example.com","expires":8000}',
			"email:bob@example.com",
			20,
			200,
		);
		insertSeed.run("deepseek", "api_key", '{"type":"api_key","key":"ds-key"}', null, 20, 200);
		insertSeed.run("openai", "api_key", '{"type":"api_key","key":"should-not-clobber"}', null, 20, 200);
		seedInit.close();

		const merged = await mergeAgentDbCredentials(targetPath, await fs.readFile(seedPath));
		expect(merged).toBe(3); // 1 updated (alice) + 2 inserted (bob, deepseek)

		// Target DB schema_version must have self-healed to 8.
		expect(simulateAgentStorageBootMigration(targetPath)).toBe(8);

		const resultDb = new Database(targetPath, { readonly: true });
		try {
			const rows = resultDb
				.query(
					"SELECT provider, credential_type, data, identity_key FROM auth_credentials ORDER BY provider, identity_key",
				)
				.all() as Array<{ provider: string; credential_type: string; data: string; identity_key: string | null }>;
			expect(rows).toHaveLength(5);
			expect(rows.find(r => r.identity_key === "email:alice@example.com")?.data).toContain("refreshed-tok");
			expect(rows.find(r => r.identity_key === "email:bob@example.com")?.data).toContain("bob-tok");
			expect(rows.find(r => r.provider === "deepseek")?.data).toContain("ds-key");
			expect(rows.find(r => r.provider === "remote-only")?.data).toContain("keep-me");
			expect(rows.find(r => r.provider === "openai")?.data).toContain("remote-openai-key");
		} finally {
			resultDb.close();
		}

		// Dynamic column discovery: works even on an extended 10-column schema (e.g. extra metadata column).
		const extendedTarget = path.join(dir, "extended.db");
		const extDb = new Database(extendedTarget);
		extDb.exec(`
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				extra_note TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL DEFAULT 0
			);
		`);
		extDb.close();
		const mergedExt = await mergeAgentDbCredentials(extendedTarget, await fs.readFile(seedPath));
		expect(mergedExt).toBe(4);
	});

	test("mergeAgentDbCredentials creates auth_credentials from seed DDL when missing in target agent.db (SB-P1-3)", async () => {
		const dir = await makeTempDir("omp-missing-auth-table-");
		const targetPath = path.join(dir, "target-no-auth.db");
		const seedPath = path.join(dir, "seed.db");

		// Simulate AgentStorage creating agent.db before SqliteAuthCredentialStore initializes auth_credentials.
		const targetInit = new Database(targetPath);
		targetInit.exec(`
			CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
			INSERT INTO schema_version(version) VALUES (8);
			CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INT, last_used_at INT, frecency REAL, frecency_at INT, frecency_count INT);
			CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INT, last_used_at INT, frecency REAL, frecency_at INT, frecency_count INT);
			CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0);
		`);
		targetInit.close();

		const seedInit = new Database(seedPath);
		seedInit.exec(`
			CREATE TABLE auth_schema_version (id INTEGER PRIMARY KEY, version INTEGER NOT NULL);
			INSERT INTO auth_schema_version VALUES (1, 3);
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				salt TEXT DEFAULT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL DEFAULT 0,
				updated_at INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX idx_auth_provider ON auth_credentials(provider);
			INSERT INTO auth_credentials (provider, credential_type, data, created_at, updated_at)
				VALUES ('devin', 'oauth', '{"type":"oauth","access":"tok-1","expires":5000}', 10, 20);
		`);
		seedInit.close();

		const merged = await mergeAgentDbCredentials(targetPath, await fs.readFile(seedPath));
		expect(merged).toBe(1);

		const verifyDb = new Database(targetPath, { readonly: true });
		try {
			const rows = verifyDb.query("SELECT provider, data FROM auth_credentials").all() as Array<{
				provider: string;
				data: string;
			}>;
			expect(rows).toEqual([{ provider: "devin", data: '{"type":"oauth","access":"tok-1","expires":5000}' }]);
			const ver = verifyDb.query("SELECT version FROM auth_schema_version WHERE id = 1").get() as {
				version: number;
			} | null;
			expect(ver?.version).toBe(3);
			const idx = verifyDb
				.query("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_auth_provider'")
				.get() as { name: string } | null;
			expect(idx?.name).toBe("idx_auth_provider");
		} finally {
			verifyDb.close();
		}
	});

	test("mergeAgentDbCredentials updates anonymous rotating OAuth refresh tokens in-place without duplicates (SB-P1-4)", async () => {
		const dir = await makeTempDir("omp-oauth-rotate-");
		const targetPath = path.join(dir, "target.db");
		const seedPath = path.join(dir, "seed.db");

		const targetInit = new Database(targetPath);
		targetInit.exec(`
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				salt TEXT DEFAULT NULL
			);
			INSERT INTO auth_credentials (provider, credential_type, data, created_at, updated_at)
				VALUES ('devin', 'oauth', '{"type":"oauth","access":"acc_v1","refresh":"rt_v1","expires":1000}', 10, 100);
		`);
		targetInit.close();

		const seedInit = new Database(seedPath);
		seedInit.exec(`
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				salt TEXT DEFAULT NULL
			);
			INSERT INTO auth_credentials (provider, credential_type, data, created_at, updated_at)
				VALUES ('devin', 'oauth', '{"type":"oauth","access":"acc_v2","refresh":"rt_v2","expires":9000}', 10, 200);
		`);
		seedInit.close();

		const merged = await mergeAgentDbCredentials(targetPath, await fs.readFile(seedPath));
		expect(merged).toBe(1);

		const verifyDb = new Database(targetPath, { readonly: true });
		try {
			const rows = verifyDb.query("SELECT id, provider, data FROM auth_credentials ORDER BY id ASC").all() as Array<{
				id: number;
				provider: string;
				data: string;
			}>;
			expect(rows).toHaveLength(1);
			expect(rows[0]?.id).toBe(1);
			expect(rows[0]?.data).toContain("acc_v2");
			expect(rows[0]?.data).toContain("rt_v2");
			expect(rows[0]?.data).not.toContain("rt_v1");
		} finally {
			verifyDb.close();
		}
	});

	test("mergeModelsYamlStrings deep-merges shared provider definitions and models by id", () => {
		const existing = [
			"providers:",
			"  openai:",
			"    baseUrl: https://remote-proxy.example.com/v1",
			"    headers:",
			"      X-Remote: keep-remote",
			"    models:",
			"      - id: remote-only-model",
			"        name: Remote Only",
			"      - id: custom-shared",
			"        name: Old Local",
			"        contextWindow: 8000",
			"        remoteFlag: true",
			"  remoteOnly:",
			"    baseUrl: https://remote.example.com/v1",
			"",
		].join("\n");

		const seed = [
			"providers:",
			"  openai:",
			"    baseUrl: https://local-proxy.example.com/v1",
			"    headers:",
			"      X-Remote: should-not-overwrite",
			"      X-Seed: from-seed",
			"    models:",
			"      - id: custom-shared",
			"        name: Updated Local",
			"        contextWindow: 128000",
			"      - id: local-added-model",
			"        name: Local Added",
			"  deepseek:",
			"    baseUrl: https://api.deepseek.com/v1",
			"",
		].join("\n");

		const mergedRaw = mergeModelsYamlStrings(existing, seed);
		const parsed = Bun.YAML.parse(mergedRaw) as {
			providers: Record<
				string,
				{
					baseUrl?: string;
					headers?: Record<string, string>;
					models?: Array<{ id: string; name?: string; contextWindow?: number; remoteFlag?: boolean }>;
				}
			>;
		};

		// Remote baseUrl and remote-only provider/headers stay intact.
		expect(parsed.providers.openai?.baseUrl).toBe("https://remote-proxy.example.com/v1");
		expect(parsed.providers.openai?.headers?.["X-Remote"]).toBe("keep-remote");
		expect(parsed.providers.openai?.headers?.["X-Seed"]).toBe("from-seed");
		expect(parsed.providers.remoteOnly?.baseUrl).toBe("https://remote.example.com/v1");
		expect(parsed.providers.deepseek?.baseUrl).toBe("https://api.deepseek.com/v1");

		// Models under shared provider key are deep-merged by id.
		const openaiModels = parsed.providers.openai?.models ?? [];
		expect(openaiModels.map(m => m.id)).toEqual(["remote-only-model", "custom-shared", "local-added-model"]);
		const sharedModel = openaiModels.find(m => m.id === "custom-shared");
		expect(sharedModel?.name).toBe("Updated Local");
		expect(sharedModel?.contextWindow).toBe(128000);
		expect(sharedModel?.remoteFlag).toBe(true);
	});

	test("canonicalizes identity_key across legacy/modern rows and prefers fresher OAuth expires over updated_at (R8)", async () => {
		const dir = await makeTempDir("omp-agent-seed-r8-");
		const targetPath = path.join(dir, "target.db");
		const seedPath = path.join(dir, "seed.db");

		const initSchema = (db: Database) => {
			db.exec(`
				CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
				INSERT INTO schema_version(version) VALUES (8);
				CREATE TABLE auth_credentials (
					id INTEGER PRIMARY KEY AUTOINCREMENT,
					provider TEXT NOT NULL,
					credential_type TEXT NOT NULL,
					data TEXT NOT NULL,
					disabled_cause TEXT,
					identity_key TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL,
					salt TEXT
				);
			`);
		};

		const target = new Database(targetPath);
		initSchema(target);
		// Legacy row (identity_key = NULL) with fresher OAuth expiry (20_000) but older updated_at (100).
		target
			.query(
				"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(
				"openai-codex",
				"oauth",
				JSON.stringify({ type: "oauth", accountId: "acct-42", access: "fresh-remote", expires: 20_000 }),
				null,
				10,
				100,
			);
		target.close();

		const seed = new Database(seedPath);
		initSchema(seed);
		// Incoming row with modern identity_key = "account:acct-42", stale expiry (5_000) but newer updated_at (999).
		seed
			.query(
				"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
			)
			.run(
				"openai-codex",
				"oauth",
				JSON.stringify({ type: "oauth", accountId: "acct-42", access: "stale-local", expires: 5_000 }),
				"account:acct-42",
				10,
				999,
			);
		seed.close();

		const changed = await mergeAgentDbCredentials(targetPath, await fs.readFile(seedPath));
		expect(changed).toBe(0);

		const verify = new Database(targetPath, { readonly: true });
		try {
			const rows = verify.query("SELECT data FROM auth_credentials WHERE provider = 'openai-codex'").all() as Array<{
				data: string;
			}>;
			// Must NOT duplicate the row AND must NOT clobber the fresher remote OAuth token!
			expect(rows).toHaveLength(1);
			expect(JSON.parse(rows[0]!.data).access).toBe("fresh-remote");
		} finally {
			verify.close();
		}
	});

	test("preferSeed mode updates shared provider fields/models, prunes removedProviders, and rotates API keys while keeping remote-only providers", async () => {
		const existing = [
			"providers:",
			"  my-proxy:",
			"    baseUrl: https://old-proxy.example.com/v1",
			"    apiKey: sk-old-key",
			"    headers:",
			"      X-Keep: keep",
			"      X-Override: old",
			"    models:",
			"      - id: old-removed-model",
			"        name: Old Removed",
			"      - id: shared-model",
			"        name: Old Name",
			"  deleted-locally:",
			"    baseUrl: https://gone.example.com/v1",
			"  remote-ollama:",
			"    baseUrl: http://127.0.0.1:11434/v1",
			"",
		].join("\n");

		const seed = [
			"providers:",
			"  my-proxy:",
			"    baseUrl: https://new-proxy.example.com/v1",
			"    apiKey: sk-new-key",
			"    headers:",
			"      X-Override: fresh",
			"    models:",
			"      - id: shared-model",
			"        name: Updated Name",
			"      - id: brand-new-model",
			"        name: Brand New",
			"",
		].join("\n");

		const mergedRaw = mergeModelsYamlStrings(existing, seed, {
			preferSeed: true,
			removedProviders: ["deleted-locally"],
		});
		const parsed = Bun.YAML.parse(mergedRaw) as {
			providers: Record<
				string,
				{
					baseUrl?: string;
					apiKey?: string;
					headers?: Record<string, string>;
					models?: Array<{ id: string; name?: string }>;
				}
			>;
		};

		// Shared provider gets authoritative local baseUrl, apiKey, headers, and exact updated models list.
		expect(parsed.providers["my-proxy"]?.baseUrl).toBe("https://new-proxy.example.com/v1");
		expect(parsed.providers["my-proxy"]?.apiKey).toBe("sk-new-key");
		expect(parsed.providers["my-proxy"]?.headers).toEqual({ "X-Override": "fresh" });
		expect(parsed.providers["my-proxy"]?.models?.map(m => m.id)).toEqual(["shared-model", "brand-new-model"]);
		// Explicitly removed provider is pruned while unrelated remote-only provider stays intact!
		expect(parsed.providers["deleted-locally"]).toBeUndefined();
		expect(parsed.providers["remote-ollama"]?.baseUrl).toBe("http://127.0.0.1:11434/v1");

		// preferSeedApiKey rotates anonymous api_key in agent.db when local key changed.
		const dir = await makeTempDir("omp-apikey-rotate-");
		const targetPath = path.join(dir, "target.db");
		const seedPath = path.join(dir, "seed.db");
		createRealV8AgentDb(targetPath);
		const tdb = new Database(targetPath);
		tdb.exec("DELETE FROM auth_credentials;");
		tdb.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("openai", "api_key", '{"type":"api_key","key":"sk-old"}', null, 10, 100);
		tdb.close();

		const sdb = new Database(seedPath);
		sdb.exec(`
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				salt TEXT DEFAULT NULL
			);
		`);
		sdb.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
		).run("openai", "api_key", '{"type":"api_key","key":"sk-rotated"}', 10, 200);
		sdb.close();

		const updatedCount = await mergeAgentDbCredentials(targetPath, await fs.readFile(seedPath), {
			preferSeedApiKey: true,
		});
		expect(updatedCount).toBe(1);
		const checkDb = new Database(targetPath, { readonly: true });
		try {
			const row = checkDb.query("SELECT data FROM auth_credentials WHERE provider = 'openai'").get() as {
				data: string;
			};
			expect(row.data).toContain("sk-rotated");
		} finally {
			checkDb.close();
		}
	});

	test("preferSeed clears removed optional provider fields and root fallbackImageCountBudget while preserving remote-only providers", () => {
		const existing = [
			"fallbackImageCountBudget: 12",
			"providers:",
			"  my-custom:",
			"    baseUrl: https://custom.example/v1",
			"    api: openai-completions",
			"    type: custom-endpoint",
			"    apiKey: sk-stale-secret",
			"    auth: apiKey",
			"    authHeader: true",
			"    disableStrictTools: true",
			"    transport: pi-native",
			"    headers:",
			"      X-Stale: old",
			"    discovery:",
			"      type: openai-models-list",
			"      timeoutMs: 3000",
			"    compat:",
			"      extraBody:",
			"        foo: bar",
			"    models:",
			"      - id: old-model",
			"        name: Old Model",
			"  remote-only:",
			"    baseUrl: http://127.0.0.1:11434/v1",
			"    apiKey: remote-keep",
			"",
		].join("\n");

		const seed = [
			"providers:",
			"  my-custom:",
			"    baseUrl: https://custom.example/v2",
			"    api: openai-completions",
			"",
		].join("\n");

		const mergedRaw = mergeModelsYamlStrings(existing, seed, { preferSeed: true });
		const parsed = Bun.YAML.parse(mergedRaw) as {
			fallbackImageCountBudget?: unknown;
			providers: Record<string, Record<string, unknown>>;
		};

		// Root fallbackImageCountBudget cleared when omitted from seed under preferSeed.
		expect(parsed.fallbackImageCountBudget).toBeUndefined();

		// All cleared optional fields on shared provider must be removed.
		expect(parsed.providers["my-custom"]).toEqual({
			baseUrl: "https://custom.example/v2",
			api: "openai-completions",
		});

		// Unrelated remote-only provider stays intact.
		expect(parsed.providers["remote-only"]).toEqual({
			baseUrl: "http://127.0.0.1:11434/v1",
			apiKey: "remote-keep",
		});
	});

	test("mergeAgentDbCredentials prunes removedCredentialProviders even when seedDbBytes is null and preserves re-added providers", async () => {
		const dir = await makeTempDir("omp-cred-prune-");
		const targetPath = path.join(dir, "target.db");
		createRealV8AgentDb(targetPath);

		const initDb = new Database(targetPath);
		initDb.exec("DELETE FROM auth_credentials;");
		const ins = initDb.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		ins.run("openai", "api_key", '{"type":"api_key","key":"sk-old"}', null, 10, 100);
		ins.run("anthropic", "oauth", '{"type":"oauth","access":"tok","expires":5000}', "email:a@example.com", 10, 100);
		ins.run("remote-only", "api_key", '{"type":"api_key","key":"keep-remote"}', null, 10, 100);
		initDb.close();

		// Null seedDbBytes (user deleted their last local credential): prunes openai + anthropic, preserves remote-only.
		const deletedCount = await mergeAgentDbCredentials(targetPath, null, {
			removedCredentialProviders: ["openai", "anthropic"],
		});
		expect(deletedCount).toBe(2);

		const checkAfterNull = new Database(targetPath, { readonly: true });
		try {
			const remaining = checkAfterNull
				.query("SELECT provider FROM auth_credentials ORDER BY provider")
				.all() as Array<{ provider: string }>;
			expect(remaining).toEqual([{ provider: "remote-only" }]);
		} finally {
			checkAfterNull.close();
		}

		// Re-adding a provider that is also listed in removedCredentialProviders keeps/inserts it rather than deleting it.
		const seedPath = path.join(dir, "seed-readd.db");
		const seedInit = new Database(seedPath);
		seedInit.exec(`
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				salt TEXT DEFAULT NULL
			);
			INSERT INTO auth_credentials (provider, credential_type, data, created_at, updated_at)
				VALUES ('openai', 'api_key', '{"type":"api_key","key":"sk-readded"}', 10, 200);
		`);
		seedInit.close();

		const readdCount = await mergeAgentDbCredentials(targetPath, await fs.readFile(seedPath), {
			preferSeedApiKey: true,
			removedCredentialProviders: ["openai", "remote-only"],
		});
		expect(readdCount).toBe(2); // 1 deleted (remote-only) + 1 inserted (openai)

		const checkAfterReadd = new Database(targetPath, { readonly: true });
		try {
			const rows = checkAfterReadd
				.query("SELECT provider, data FROM auth_credentials ORDER BY provider")
				.all() as Array<{ provider: string; data: string }>;
			expect(rows).toEqual([{ provider: "openai", data: '{"type":"api_key","key":"sk-readded"}' }]);
		} finally {
			checkAfterReadd.close();
		}
	});

	test("preferSeedApiKey rotates anonymous and named API keys despite clock skew while preserving OAuth freshness protection", async () => {
		const dir = await makeTempDir("omp-cred-clock-skew-");
		const targetPath = path.join(dir, "target.db");
		const seedPath = path.join(dir, "seed.db");

		const schema = `
			CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
			INSERT INTO schema_version(version) VALUES (8);
			CREATE TABLE auth_credentials (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				provider TEXT NOT NULL,
				credential_type TEXT NOT NULL,
				data TEXT NOT NULL,
				disabled_cause TEXT DEFAULT NULL,
				identity_key TEXT DEFAULT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				salt TEXT DEFAULT NULL
			);
		`;

		const targetDb = new Database(targetPath);
		targetDb.exec(schema);
		const insTarget = targetDb.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		// Remote clock is ahead (updated_at = 99999) for all rows.
		insTarget.run("openai", "api_key", '{"type":"api_key","key":"sk-remote-old"}', null, 10, 99999);
		insTarget.run(
			"deepseek",
			"api_key",
			'{"type":"api_key","key":"ds-remote-old","label":"work"}',
			"label:work",
			10,
			99999,
		);
		insTarget.run(
			"anthropic",
			"oauth",
			'{"type":"oauth","access":"fresh-remote-oauth","email":"u@example.com","expires":90000}',
			"email:u@example.com",
			10,
			99999,
		);
		targetDb.close();

		const seedDb = new Database(seedPath);
		seedDb.exec(schema);
		const insSeed = seedDb.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, identity_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
		);
		// Local clock is behind (updated_at = 100 < 99999) for API keys AND stale OAuth.
		insSeed.run("openai", "api_key", '{"type":"api_key","key":"sk-local-rotated"}', null, 10, 100);
		insSeed.run(
			"deepseek",
			"api_key",
			'{"type":"api_key","key":"ds-local-rotated","label":"work"}',
			"label:work",
			10,
			100,
		);
		insSeed.run(
			"anthropic",
			"oauth",
			'{"type":"oauth","access":"stale-local-oauth","email":"u@example.com","expires":5000}',
			"email:u@example.com",
			10,
			100,
		);
		seedDb.close();

		const changed = await mergeAgentDbCredentials(targetPath, await fs.readFile(seedPath), {
			preferSeedApiKey: true,
		});
		expect(changed).toBe(2); // Both API keys rotated; stale OAuth skipped!

		const verifyDb = new Database(targetPath, { readonly: true });
		try {
			const rows = verifyDb.query("SELECT provider, data FROM auth_credentials ORDER BY provider").all() as Array<{
				provider: string;
				data: string;
			}>;
			expect(rows.find(r => r.provider === "openai")?.data).toContain("sk-local-rotated");
			expect(rows.find(r => r.provider === "deepseek")?.data).toContain("ds-local-rotated");
			expect(rows.find(r => r.provider === "anthropic")?.data).toContain("fresh-remote-oauth");
		} finally {
			verifyDb.close();
		}
	});

	test("mergeAuthJsonStrings prunes removedProviders even when seedRaw is empty while preserving remote-only and re-added keys", () => {
		const existing = JSON.stringify({
			openai: { type: "api_key", key: "sk-old" },
			groq: { type: "api_key", key: "g-old" },
			"remote-only": { type: "api_key", key: "keep-me" },
		});

		const prunedEmptySeed = JSON.parse(
			mergeAuthJsonStrings(existing, "", {
				preferSeed: true,
				removedProviders: ["openai", "groq"],
			}),
		) as Record<string, unknown>;
		expect(prunedEmptySeed).toEqual({
			"remote-only": { type: "api_key", key: "keep-me" },
		});

		// Provider re-added in seed is updated instead of pruned.
		const readded = JSON.parse(
			mergeAuthJsonStrings(existing, JSON.stringify({ openai: { type: "api_key", key: "sk-fresh" } }), {
				preferSeed: true,
				removedProviders: ["openai", "groq"],
			}),
		) as Record<string, unknown>;
		expect(readded).toEqual({
			openai: { type: "api_key", key: "sk-fresh" },
			"remote-only": { type: "api_key", key: "keep-me" },
		});
	});

	test("mergeModelsYamlStrings and mergeAuthJsonStrings preserve re-added providers when remote file is missing (P2-9)", () => {
		const modelsSeed = "providers:\n  readded-proxy:\n    baseUrl: https://readded.example/v1\n";
		const mergedModelsNull = mergeModelsYamlStrings(null, modelsSeed, {
			preferSeed: true,
			removedProviders: ["readded-proxy"],
		});
		const parsedModels = Bun.YAML.parse(mergedModelsNull) as { providers: Record<string, { baseUrl?: string }> };
		expect(parsedModels.providers["readded-proxy"]?.baseUrl).toBe("https://readded.example/v1");
		expect(mergeModelsYamlStrings("", "", { preferSeed: true, removedProviders: ["readded-proxy"] })).toBe(
			"providers: {}\n",
		);

		const authSeed = JSON.stringify({
			openai: { type: "api_key", key: "sk-readded" },
		});
		const mergedAuthNull = mergeAuthJsonStrings(null, authSeed, {
			preferSeed: true,
			removedProviders: ["openai"],
		});
		expect(JSON.parse(mergedAuthNull)).toEqual({
			openai: { type: "api_key", key: "sk-readded" },
		});
		expect(mergeAuthJsonStrings(null, "", { preferSeed: true, removedProviders: ["openai"] })).toBe("{}\n");
	});
});
