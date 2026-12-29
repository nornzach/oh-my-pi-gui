import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BOT_DB_SCHEMA_VERSION, NewerDatabaseSchemaError, readSqliteUserVersion } from "../../shared/bot-db-version";
import {
	BootCrashTracker,
	BotHostSafeModeServer,
	probeDbSchemaVersionReadOnly,
	resolveSafeModeUpgradeCallback,
} from "./safe-mode";
import { BotStore } from "./store";

const cleanups: Array<() => void> = [];

afterEach(() => {
	for (const cleanup of cleanups.splice(0)) {
		cleanup();
	}
});

function makeTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function sha256File(filePath: string): string {
	return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function createFutureSchemaDb(dbPath: string, futureVersion: number, rawApiToken?: string): void {
	const db = new Database(dbPath);
	try {
		db.exec(`
			CREATE TABLE bots (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL
			);
			CREATE TABLE api_tokens (
				id TEXT PRIMARY KEY,
				name TEXT NOT NULL,
				token_hash TEXT NOT NULL UNIQUE,
				created_at INTEGER NOT NULL,
				last_used_at INTEGER,
				revoked_at INTEGER
			);
			INSERT INTO bots(id, name) VALUES ('bot-future-1', 'Future Chief');
		`);
		if (rawApiToken) {
			const hash = createHash("sha256").update(rawApiToken).digest("hex");
			db.query(
				"INSERT INTO api_tokens(id, name, token_hash, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, NULL, NULL)",
			).run("tok-admin-1", "Admin Desktop", hash, Date.now());
			const revokedHash = createHash("sha256").update("revoked-token-xyz").digest("hex");
			db.query(
				"INSERT INTO api_tokens(id, name, token_hash, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, NULL, ?)",
			).run("tok-revoked-1", "Revoked Device", revokedHash, Date.now() - 10_000, Date.now() - 1_000);
		}
		db.exec(`PRAGMA user_version = ${futureVersion}`);
	} finally {
		db.close();
	}
}

describe("M9 BotStore PRAGMA user_version guard, Safe Mode server, BootCrashTracker & migration matrix", () => {
	it("1. refuses PRAGMA user_version = 999 with NewerDatabaseSchemaError and ZERO byte/sidecar mutations", () => {
		const dir = makeTempDir("omp-m9-guard-");
		const dbPath = path.join(dir, "bot-host.db");
		createFutureSchemaDb(dbPath, 999);

		const beforeHash = sha256File(dbPath);
		expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);

		let caught: unknown = null;
		try {
			new BotStore(dbPath);
		} catch (err) {
			caught = err;
		}

		expect(caught).toBeInstanceOf(NewerDatabaseSchemaError);
		const schemaErr = caught as NewerDatabaseSchemaError;
		expect(schemaErr.dbSchemaVersion).toBe(999);
		expect(schemaErr.supportedSchemaVersion).toBe(BOT_DB_SCHEMA_VERSION);
		expect(schemaErr.dbPath).toBe(dbPath);

		// DB file bytes must be 100% identical and ZERO WAL/SHM sidecar files created!
		expect(sha256File(dbPath)).toBe(beforeHash);
		expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
	});

	it("2. runs BotHostSafeModeServer read-only with /health, /api/host/info, 503 catch-all, and authenticated /api/host/upgrade without touching DB bytes", async () => {
		const dir = makeTempDir("omp-m9-safemode-");
		const dbPath = path.join(dir, "bot-host.db");
		const adminToken = "safe-mode-real-bearer-token-999";
		createFutureSchemaDb(dbPath, 999, adminToken);
		const beforeHash = sha256File(dbPath);

		const upgradeActors: string[] = [];
		const safeServer = new BotHostSafeModeServer({
			safeModeReason: "Database schema version 999 is newer than supported version.",
			dbPath,
			dbSchemaVersion: 999,
			crashCount: 1,
			recoveryHint: "Upgrade bot-host binary.",
			hostBackend: "native",
			hostPlatform: process.platform,
			onUpgrade: async actorTokenId => {
				upgradeActors.push(actorTokenId);
				return { ok: true, status: "restarting", message: "Upgrading from Safe Mode." };
			},
		});
		const httpServer = safeServer.start(0, "127.0.0.1");
		cleanups.push(() => safeServer.stop());
		const baseUrl = `http://127.0.0.1:${httpServer.port}`;

		// GET /health
		const healthRes = await fetch(`${baseUrl}/health`);
		expect(healthRes.status).toBe(200);
		const health = (await healthRes.json()) as {
			ok: boolean;
			safeMode: boolean;
			bootId: string;
			safeModeReason: string;
			dbSchemaVersion: number;
			hostSchemaVersion: number;
			crashCount: number;
			recoveryHint: string;
			capabilities: string[];
		};
		expect(health.ok).toBe(true);
		expect(health.safeMode).toBe(true);
		expect(typeof health.bootId).toBe("string");
		expect(health.bootId.length).toBeGreaterThan(0);
		expect(health.dbSchemaVersion).toBe(999);
		expect(health.hostSchemaVersion).toBe(BOT_DB_SCHEMA_VERSION);
		expect(health.crashCount).toBe(1);
		expect(health.recoveryHint).toContain("Upgrade");
		expect(health.capabilities).toContain("safe-mode");
		expect(health.capabilities).toContain("host-upgrade");

		// GET /api/host/info
		const infoRes = await fetch(`${baseUrl}/api/host/info`);
		expect(infoRes.status).toBe(200);
		const info = (await infoRes.json()) as {
			safeMode: boolean;
			bootId: string;
			canSelfUpgrade: boolean;
			dbSchemaVersion: number;
			hostSchemaVersion: number;
		};
		expect(info.safeMode).toBe(true);
		expect(info.bootId).toBe(health.bootId);
		expect(info.canSelfUpgrade).toBe(true);
		expect(info.dbSchemaVersion).toBe(999);
		expect(info.hostSchemaVersion).toBe(BOT_DB_SCHEMA_VERSION);

		// GET /api/bootstrap -> 503 safeMode: true
		const bootstrapRes = await fetch(`${baseUrl}/api/bootstrap`);
		expect(bootstrapRes.status).toBe(503);
		const bootstrapBody = (await bootstrapRes.json()) as { safeMode: boolean; error: string };
		expect(bootstrapBody.safeMode).toBe(true);
		expect(bootstrapBody.error).toContain("Safe Mode");

		// Unauthenticated & revoked POST /api/host/upgrade -> 401
		const unauthUpgrade = await fetch(`${baseUrl}/api/host/upgrade`, { method: "POST" });
		expect(unauthUpgrade.status).toBe(401);
		const wrongUpgrade = await fetch(`${baseUrl}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: "Bearer wrong-token" },
		});
		expect(wrongUpgrade.status).toBe(401);
		const revokedUpgrade = await fetch(`${baseUrl}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: "Bearer revoked-token-xyz" },
		});
		expect(revokedUpgrade.status).toBe(401);
		expect(upgradeActors).toEqual([]);

		// Authorized POST /api/host/upgrade via read-only api_tokens lookup -> 200
		const okUpgrade = await fetch(`${baseUrl}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(okUpgrade.status).toBe(200);
		const upgradeBody = (await okUpgrade.json()) as { ok: boolean; status: string };
		expect(upgradeBody.ok).toBe(true);
		expect(upgradeBody.status).toBe("restarting");
		expect(upgradeActors).toEqual(["tok-admin-1"]);

		// Verify DB SHA-256 is STILL 100% untouched and NO -wal/-shm sidecars were created!
		expect(sha256File(dbPath)).toBe(beforeHash);
		expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);

		// Safe Mode server without onUpgrade callback returns 501 when authenticated
		const noUpgradeServer = new BotHostSafeModeServer({
			safeModeReason: "Manual repair required.",
			dbPath,
			dbSchemaVersion: 999,
		});
		const noUpgradeHttp = noUpgradeServer.start(0, "127.0.0.1");
		cleanups.push(() => noUpgradeServer.stop());
		const noUpgradeRes = await fetch(`http://127.0.0.1:${noUpgradeHttp.port}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(noUpgradeRes.status).toBe(501);
		expect(sha256File(dbPath)).toBe(beforeHash);
	});

	it("3. BootCrashTracker triggers crashLoopDetected on 3rd boot inside 5 minutes and clears on markHealthy()", () => {
		const dir = makeTempDir("omp-m9-crash-");
		const tracker = new BootCrashTracker(dir);
		const t0 = 1_750_000_000_000;

		const first = tracker.recordBootAttempt(t0);
		expect(first).toEqual({ crashLoopDetected: false, crashCount: 1 });

		const second = tracker.recordBootAttempt(t0 + 30_000);
		expect(second).toEqual({ crashLoopDetected: false, crashCount: 2 });

		const third = tracker.recordBootAttempt(t0 + 60_000);
		expect(third).toEqual({ crashLoopDetected: true, crashCount: 3 });

		// Sliding window: entries older than 5 minutes are pruned automatically
		const afterWindow = tracker.recordBootAttempt(t0 + 7 * 60_000);
		expect(afterWindow).toEqual({ crashLoopDetected: false, crashCount: 1 });

		// markHealthy clears crash history completely
		tracker.markHealthy();
		expect(fs.existsSync(tracker.filePath)).toBe(false);
		const fresh = tracker.recordBootAttempt(t0 + 7 * 60_000 + 5_000);
		expect(fresh).toEqual({ crashLoopDetected: false, crashCount: 1 });
	});

	it("4a. upgrades frozen v1.10.x minimal SQLite snapshot cleanly with intact seeded data & working FTS5", () => {
		const dir = makeTempDir("omp-m9-v110-");
		const dbPath = path.join(dir, "bot-host.db");
		const seededNow = 1_740_000_000_000;

		// Build a frozen v1.10.x minimal schema (user_version = 0, before executive/threads/mcp tables)
		const legacyDb = new Database(dbPath);
		try {
			legacyDb.exec(`
				CREATE TABLE bots (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					avatar TEXT NOT NULL,
					instructions TEXT NOT NULL,
					model TEXT NOT NULL,
					engine TEXT NOT NULL,
					status TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE TABLE messages (
					id TEXT PRIMARY KEY,
					bot_id TEXT NOT NULL,
					run_id TEXT,
					role TEXT NOT NULL,
					content TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
				CREATE TABLE routines (
					id TEXT PRIMARY KEY,
					bot_id TEXT NOT NULL,
					name TEXT NOT NULL,
					prompt TEXT NOT NULL,
					schedule TEXT NOT NULL,
					enabled INTEGER NOT NULL,
					next_run_at INTEGER,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE TABLE bot_memory (
					id TEXT PRIMARY KEY,
					scope TEXT NOT NULL,
					scope_id TEXT NOT NULL,
					text TEXT NOT NULL,
					author TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
				CREATE TABLE settings (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL
				);
			`);
			legacyDb
				.query(
					"INSERT INTO bots(id, name, avatar, instructions, model, engine, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					"bot-v110",
					"Legacy Chief",
					"bot",
					"Custom legacy instructions",
					"claude-sonnet-4",
					"omp",
					"ready",
					seededNow,
					seededNow,
				);
			legacyDb
				.query("INSERT INTO messages(id, bot_id, run_id, role, content, created_at) VALUES (?, ?, NULL, ?, ?, ?)")
				.run("msg-v110", "bot-v110", "user", "Remember our Q3 migration milestone", seededNow + 1000);
			legacyDb
				.query(
					"INSERT INTO routines(id, bot_id, name, prompt, schedule, enabled, next_run_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					"rt-v110",
					"bot-v110",
					"Daily Standup",
					"Summarize yesterday",
					JSON.stringify({ kind: "interval", everyMs: 86_400_000, anchor: seededNow }),
					1,
					seededNow + 86_400_000,
					seededNow,
					seededNow,
				);
			legacyDb
				.query("INSERT INTO bot_memory(id, scope, scope_id, text, author, created_at) VALUES (?, ?, ?, ?, ?, ?)")
				.run("mem-v110", "bot", "bot-v110", "Production cluster uses BlueGreen canary rollout", "user", seededNow);
		} finally {
			legacyDb.close();
		}

		const store = new BotStore(dbPath);
		cleanups.push(() => store.close());

		// All seeded records survive intact
		const bot = store.getBot("bot-v110");
		expect(bot).not.toBeNull();
		expect(bot?.name).toBe("Legacy Chief");
		expect(bot?.instructions).toBe("Custom legacy instructions");

		const msgs = store.listMessages("bot-v110");
		expect(msgs.some(m => m.id === "msg-v110" && m.content.includes("Q3 migration milestone"))).toBe(true);

		const routine = store.getRoutine("rt-v110");
		expect(routine).not.toBeNull();
		expect(routine?.name).toBe("Daily Standup");
		expect(routine?.enabled).toBe(true);

		// FTS5 search finds migrated legacy memory!
		const ftsHits = store.searchMemories([{ scope: "bot", scopeId: "bot-v110" }], "BlueGreen canary", 10);
		expect(ftsHits.length).toBeGreaterThanOrEqual(1);
		expect(ftsHits[0]?.content).toContain("BlueGreen canary rollout");

		// Close and inspect SQLite pragmas directly
		store.close();
		const verifyDb = new Database(dbPath, { readonly: true });
		try {
			const integrity = verifyDb.query("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
			expect(integrity).toEqual([{ integrity_check: "ok" }]);
			const fkCheck = verifyDb.query("PRAGMA foreign_key_check").all();
			expect(fkCheck).toEqual([]);
			const uv = verifyDb.query("PRAGMA user_version").get() as { user_version: number };
			expect(uv.user_version).toBe(BOT_DB_SCHEMA_VERSION);
		} finally {
			verifyDb.close();
		}
	});

	it("4b. upgrades frozen v1.11.0 SQLite snapshot with groups, sessions, threads, and memories cleanly", () => {
		const dir = makeTempDir("omp-m9-v111-");
		const dbPath = path.join(dir, "bot-host.db");
		const seededNow = 1_745_000_000_000;

		// Build a frozen v1.11.0 schema (user_version = 11, prior to M10 mcp_grants / mcp_idempotency)
		const v111Db = new Database(dbPath);
		try {
			v111Db.exec(`
				CREATE TABLE bots (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					avatar TEXT NOT NULL,
					role TEXT,
					is_main INTEGER DEFAULT 0,
					instructions TEXT NOT NULL,
					model TEXT NOT NULL,
					engine TEXT NOT NULL,
					status TEXT NOT NULL,
					trust_zone TEXT DEFAULT 'privileged',
					autonomy_track TEXT DEFAULT 'executive',
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE TABLE groups (
					id TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					notice TEXT NOT NULL,
					member_ids TEXT NOT NULL,
					admin_bot_id TEXT,
					owner_bot_id TEXT,
					mode TEXT NOT NULL,
					work_dir TEXT,
					kind TEXT NOT NULL DEFAULT 'persistent',
					section TEXT,
					pinned INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE TABLE group_messages (
					id TEXT PRIMARY KEY,
					group_id TEXT NOT NULL,
					run_id TEXT,
					sender_kind TEXT NOT NULL,
					sender_bot_id TEXT,
					content TEXT NOT NULL,
					mentions TEXT NOT NULL,
					intent TEXT NOT NULL,
					session_id TEXT,
					round INTEGER,
					stance TEXT,
					created_at INTEGER NOT NULL
				);
				CREATE TABLE bot_group_sessions (
					id TEXT PRIMARY KEY,
					group_id TEXT NOT NULL,
					group_name TEXT NOT NULL,
					initiated_by_bot_id TEXT,
					owner_bot_id TEXT,
					origin_run_id TEXT,
					topic TEXT NOT NULL,
					status TEXT NOT NULL,
					current_round INTEGER NOT NULL,
					max_rounds INTEGER NOT NULL,
					participant_ids TEXT NOT NULL,
					participant_labels TEXT NOT NULL DEFAULT '{}',
					active_speaker_ids TEXT NOT NULL,
					passed_by_round TEXT NOT NULL,
					conclusion_summary TEXT,
					human_intervened INTEGER NOT NULL DEFAULT 0,
					sync_with_origin INTEGER NOT NULL DEFAULT 0,
					started_at INTEGER NOT NULL,
					ended_at INTEGER
				);
				CREATE TABLE bot_threads (
					id TEXT PRIMARY KEY,
					bot_id TEXT NOT NULL,
					title TEXT NOT NULL,
					parent_thread_id TEXT,
					branch_message_id TEXT,
					session_file TEXT,
					handoff_pending INTEGER NOT NULL DEFAULT 0,
					handoff_packet TEXT,
					archived INTEGER NOT NULL DEFAULT 0,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE TABLE bot_memories (
					id TEXT PRIMARY KEY,
					scope TEXT NOT NULL,
					scope_id TEXT NOT NULL,
					content TEXT NOT NULL,
					kind TEXT NOT NULL DEFAULT 'fact',
					pinned INTEGER NOT NULL DEFAULT 0,
					author TEXT NOT NULL DEFAULT 'user',
					source_run_id TEXT,
					created_at INTEGER NOT NULL,
					updated_at INTEGER NOT NULL
				);
				CREATE TABLE settings (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL
				);
				PRAGMA user_version = 11;
			`);
			v111Db
				.query(
					"INSERT INTO bots(id, name, avatar, role, is_main, instructions, model, engine, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					"bot-chief-11",
					"Chief",
					"chief",
					"Chief of Staff",
					1,
					"Lead the team cleanly",
					"claude-sonnet-4",
					"omp",
					"ready",
					seededNow,
					seededNow,
				);
			v111Db
				.query(
					"INSERT INTO groups(id, name, notice, member_ids, admin_bot_id, owner_bot_id, mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					"grp-11",
					"Release War Room",
					"Track v1.12 rollout",
					JSON.stringify(["bot-chief-11"]),
					"bot-chief-11",
					"bot-chief-11",
					"admin",
					seededNow,
					seededNow,
				);
			v111Db
				.query(
					"INSERT INTO bot_group_sessions(id, group_id, group_name, initiated_by_bot_id, owner_bot_id, topic, status, current_round, max_rounds, participant_ids, active_speaker_ids, passed_by_round, conclusion_summary, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					"gsess-11",
					"grp-11",
					"Release War Room",
					"bot-chief-11",
					"bot-chief-11",
					"Schema safety plan",
					"concluded",
					2,
					3,
					JSON.stringify(["bot-chief-11"]),
					"[]",
					"{}",
					"Approved PRAGMA user_version read-only probe",
					seededNow,
					seededNow + 60_000,
				);
			v111Db
				.query("INSERT INTO bot_threads(id, bot_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
				.run("thr-11", "bot-chief-11", "Upgrade investigation", seededNow, seededNow);
			v111Db
				.query(
					"INSERT INTO bot_memories(id, scope, scope_id, content, kind, pinned, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run(
					"mem-11",
					"team",
					"global",
					"Kubernetes ingress uses cert-manager wildcard TLS",
					"fact",
					1,
					"user",
					seededNow,
					seededNow,
				);
		} finally {
			v111Db.close();
		}

		const store = new BotStore(dbPath);
		cleanups.push(() => store.close());

		// Seeded v1.11.0 rows survive intact
		expect(store.getGroup("grp-11")?.name).toBe("Release War Room");
		expect(store.getGroupSession("gsess-11")?.conclusionSummary).toBe("Approved PRAGMA user_version read-only probe");
		expect(store.getThread("thr-11")?.title).toBe("Upgrade investigation");

		// FTS5 search works on upgraded memories table (both existing and newly added)
		const existingHits = store.searchMemories([{ scope: "team", scopeId: "global" }], "wildcard TLS", 10);
		expect(existingHits.some(m => m.id === "mem-11")).toBe(true);

		store.addMemoryItem({
			scope: "bot",
			scopeId: "bot-chief-11",
			content: "Post-upgrade observability dashboard enabled",
			kind: "note",
		});
		const freshHits = store.searchMemories(
			[{ scope: "bot", scopeId: "bot-chief-11" }],
			"observability dashboard",
			10,
		);
		expect(freshHits.some(m => m.content.includes("observability dashboard"))).toBe(true);

		// New M10 MCP tables exist and work cleanly after upgrade
		const grantRes = store.createMcpGrant({
			name: "Upgraded Grant",
			allowedActions: ["read_status"],
			allowedBotIds: ["*"],
		});
		expect(grantRes.token.startsWith("omp_mcp_")).toBe(true);
		expect(store.listMcpGrants().some(g => g.id === grantRes.grant.id)).toBe(true);

		store.close();
		const verifyDb = new Database(dbPath, { readonly: true });
		try {
			const integrity = verifyDb.query("PRAGMA integrity_check").all() as Array<{ integrity_check: string }>;
			expect(integrity).toEqual([{ integrity_check: "ok" }]);
			const fkCheck = verifyDb.query("PRAGMA foreign_key_check").all();
			expect(fkCheck).toEqual([]);
			const uv = verifyDb.query("PRAGMA user_version").get() as { user_version: number };
			expect(uv.user_version).toBe(BOT_DB_SCHEMA_VERSION);
		} finally {
			verifyDb.close();
		}
	});

	it("5. P1-1: WAL-mode DB with uncheckpointed user_version = 999 in a read-only directory throws NewerDatabaseSchemaError with ZERO -shm sidecars and identical SHA-256", () => {
		const srcDir = makeTempDir("omp-m9-wal-src-");
		const roDir = makeTempDir("omp-m9-wal-ro-");
		const srcDbPath = path.join(srcDir, "bot-host.db");
		const roDbPath = path.join(roDir, "bot-host.db");

		// Create a WAL-mode DB where user_version = 999 is committed ONLY inside the uncheckpointed -wal file
		const writer = new Database(srcDbPath);
		try {
			writer.exec(`
				PRAGMA journal_mode = WAL;
				PRAGMA wal_autocheckpoint = 0;
				CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT NOT NULL);
				INSERT INTO bots(id, name) VALUES ('bot-wal-1', 'WAL Chief');
				PRAGMA user_version = 999;
			`);
			fs.copyFileSync(srcDbPath, roDbPath);
			fs.copyFileSync(`${srcDbPath}-wal`, `${roDbPath}-wal`);
		} finally {
			writer.close();
		}

		// Confirm user_version = 999 is in -wal (main DB header still has 0) and no -shm exists
		expect(fs.readFileSync(roDbPath).readUInt32BE(60)).toBe(0);
		expect(fs.statSync(`${roDbPath}-wal`).size).toBeGreaterThan(0);
		expect(fs.existsSync(`${roDbPath}-shm`)).toBe(false);

		const beforeDbHash = sha256File(roDbPath);
		const beforeWalHash = sha256File(`${roDbPath}-wal`);

		// Lock directory & files read-only (0o555 / 0o444) before probing and opening BotStore
		fs.chmodSync(roDbPath, 0o444);
		fs.chmodSync(`${roDbPath}-wal`, 0o444);
		fs.chmodSync(roDir, 0o555);
		cleanups.unshift(() => {
			try {
				fs.chmodSync(roDir, 0o755);
				fs.chmodSync(roDbPath, 0o644);
				fs.chmodSync(`${roDbPath}-wal`, 0o644);
			} catch {
				// ignore
			}
		});

		expect(readSqliteUserVersion(roDbPath)).toBe(999);
		expect(probeDbSchemaVersionReadOnly(roDbPath)).toBe(999);

		let caught: unknown = null;
		try {
			new BotStore(roDbPath);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(NewerDatabaseSchemaError);
		expect((caught as NewerDatabaseSchemaError).dbSchemaVersion).toBe(999);

		// ZERO -shm sidecar created and 100% identical SHA-256 on both main DB and WAL!
		expect(fs.existsSync(`${roDbPath}-shm`)).toBe(false);
		expect(sha256File(roDbPath)).toBe(beforeDbHash);
		expect(sha256File(`${roDbPath}-wal`)).toBe(beforeWalHash);
	});

	it("6. P1-1 & P1-2: Safe Mode authenticates upgrade on read-only WAL DB via immutable=1 fallback (only when no non-empty -wal exists) and clears boot-crash.json before spawning upgrade", async () => {
		const dir = makeTempDir("omp-m9-ro-upgrade-");
		const roDir = path.join(dir, "ro-db");
		fs.mkdirSync(roDir, { recursive: true });
		const dbPath = path.join(roDir, "bot-host.db");
		const adminToken = "safe-mode-ro-wal-token-123";

		// Build WAL-mode DB with api_tokens, checkpoint cleanly, and strip -wal/-shm
		createFutureSchemaDb(dbPath, 999, adminToken);
		const walSetup = new Database(dbPath);
		try {
			walSetup.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE);");
		} finally {
			walSetup.close();
		}
		fs.rmSync(`${dbPath}-wal`, { force: true });
		fs.rmSync(`${dbPath}-shm`, { force: true });
		const beforeHash = sha256File(dbPath);

		// Make DB directory read-only so regular SQLite WAL readonly open cannot create -shm
		fs.chmodSync(dbPath, 0o444);
		fs.chmodSync(roDir, 0o555);
		cleanups.unshift(() => {
			try {
				fs.chmodSync(roDir, 0o755);
				fs.chmodSync(dbPath, 0o644);
			} catch {
				// ignore
			}
		});

		// Simulate 3 crashes inside 5 minutes so boot-crash.json triggers crashLoopDetected
		const dataDir = path.join(dir, "data");
		fs.mkdirSync(dataDir, { recursive: true });
		const crashTracker = new BootCrashTracker(dataDir);
		const t0 = Date.now();
		crashTracker.recordBootAttempt(t0 - 20_000);
		crashTracker.recordBootAttempt(t0 - 10_000);
		const third = crashTracker.recordBootAttempt(t0);
		expect(third.crashLoopDetected).toBe(true);
		expect(fs.existsSync(crashTracker.filePath)).toBe(true);

		const markerFile = path.join(dir, "upgrade-ran.marker");
		const prevUpgradeCmd = process.env.OMP_BOT_UPGRADE_CMD;
		process.env.OMP_BOT_UPGRADE_CMD = `touch '${markerFile.replaceAll("'", "'\\''")}'`;
		cleanups.push(() => {
			if (prevUpgradeCmd === undefined) delete process.env.OMP_BOT_UPGRADE_CMD;
			else process.env.OMP_BOT_UPGRADE_CMD = prevUpgradeCmd;
		});

		const onUpgrade = resolveSafeModeUpgradeCallback({
			hostBackend: "native",
			dataDir,
			crashTracker,
		});
		expect(onUpgrade).toBeDefined();

		const safeServer = new BotHostSafeModeServer({
			safeModeReason: "Crash loop detected",
			dbPath,
			dbSchemaVersion: 999,
			crashCount: third.crashCount,
			hostBackend: "native",
			onUpgrade,
		});
		const httpServer = safeServer.start(0, "127.0.0.1");
		cleanups.push(() => safeServer.stop());
		const baseUrl = `http://127.0.0.1:${httpServer.port}`;

		// GET /health includes non-empty bootId
		const healthRes = await fetch(`${baseUrl}/health`);
		expect(healthRes.status).toBe(200);
		const healthBody = (await healthRes.json()) as { ok: boolean; safeMode: boolean; bootId?: string };
		expect(healthBody.ok).toBe(true);
		expect(healthBody.safeMode).toBe(true);
		expect(typeof healthBody.bootId).toBe("string");
		expect(healthBody.bootId!.length).toBeGreaterThan(0);

		// POST /api/host/upgrade authenticates against read-only WAL DB via immutable=1 fallback
		const upgradeRes = await fetch(`${baseUrl}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(upgradeRes.status).toBe(200);
		const upgradeJson = (await upgradeRes.json()) as { ok: boolean; status: string };
		expect(upgradeJson.ok).toBe(true);
		expect(upgradeJson.status).toBe("restarting");

		// boot-crash.json is cleared immediately so next boot does NOT re-enter Safe Mode!
		expect(fs.existsSync(crashTracker.filePath)).toBe(false);
		const nextBoot = crashTracker.recordBootAttempt(Date.now());
		expect(nextBoot).toEqual({ crashLoopDetected: false, crashCount: 1 });

		// Wait for detached upgrade script marker to finish before cleanup deletes temp dir
		const deadline = Date.now() + 3_000;
		while (!fs.existsSync(markerFile) && Date.now() < deadline) {
			await Bun.sleep(25);
		}
		expect(fs.existsSync(markerFile)).toBe(true);

		// Verify DB untouched & zero -shm sidecars created
		expect(sha256File(dbPath)).toBe(beforeHash);
		expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);

		// Fail-closed check: if a non-empty -wal exists in a read-only WAL dir, immutable=1 fallback MUST NOT run
		const walRoDir = makeTempDir("omp-m9-wal-nonempty-ro-");
		const walSrcDir = makeTempDir("omp-m9-wal-nonempty-src-");
		const walSrcDb = path.join(walSrcDir, "bot-host.db");
		const walRoDb = path.join(walRoDir, "bot-host.db");
		createFutureSchemaDb(walSrcDb, 999, adminToken);
		const walWriter = new Database(walSrcDb);
		try {
			walWriter.exec(
				"PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; UPDATE api_tokens SET revoked_at = 1750000000000 WHERE id = 'tok-admin-1';",
			);
			fs.copyFileSync(walSrcDb, walRoDb);
			fs.copyFileSync(`${walSrcDb}-wal`, `${walRoDb}-wal`);
		} finally {
			walWriter.close();
		}
		expect(fs.statSync(`${walRoDb}-wal`).size).toBeGreaterThan(0);
		fs.chmodSync(walRoDb, 0o444);
		fs.chmodSync(`${walRoDb}-wal`, 0o444);
		fs.chmodSync(walRoDir, 0o555);
		cleanups.unshift(() => {
			try {
				fs.chmodSync(walRoDir, 0o755);
				fs.chmodSync(walRoDb, 0o644);
				fs.chmodSync(`${walRoDb}-wal`, 0o644);
			} catch {
				// ignore
			}
		});
		const failClosedServer = new BotHostSafeModeServer({
			safeModeReason: "Uncheckpointed WAL on ro dir",
			dbPath: walRoDb,
			dbSchemaVersion: 999,
			onUpgrade: async () => ({ ok: true, status: "restarting", message: "Should not run" }),
		});
		const failClosedHttp = failClosedServer.start(0, "127.0.0.1");
		cleanups.push(() => failClosedServer.stop());
		const failClosedRes = await fetch(`http://127.0.0.1:${failClosedHttp.port}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(failClosedRes.status).toBe(401);
		expect(fs.existsSync(`${walRoDb}-shm`)).toBe(false);
	});

	it("7. M9 P2 #10: BootCrashTracker resets crash counter when appVersion or gitCommit changes, and Safe Mode /health exposes upgradeStatus failure immediately", async () => {
		const dir = makeTempDir("omp-m9-version-reset-");
		const dataDir = path.join(dir, "data");
		fs.mkdirSync(dataDir, { recursive: true });
		const t0 = 1_760_000_000_000;

		// Old binary crashes 3 times -> enters crash loop and persists appVersion + gitCommit in boot-crash.json
		const oldTracker = new BootCrashTracker(dataDir, { appVersion: "1.14.0", gitCommit: "aaaa111" });
		expect(oldTracker.recordBootAttempt(t0)).toEqual({ crashLoopDetected: false, crashCount: 1 });
		expect(oldTracker.recordBootAttempt(t0 + 5_000)).toEqual({ crashLoopDetected: false, crashCount: 2 });
		expect(oldTracker.recordBootAttempt(t0 + 10_000)).toEqual({ crashLoopDetected: true, crashCount: 3 });

		const savedRaw = JSON.parse(fs.readFileSync(oldTracker.filePath, "utf8")) as {
			appVersion?: string;
			gitCommit?: string;
			attempts?: number[];
		};
		expect(savedRaw.appVersion).toBe("1.14.0");
		expect(savedRaw.gitCommit).toBe("aaaa111");
		expect(savedRaw.attempts).toHaveLength(3);

		// Upgraded binary with new appVersion boots 5s later -> MUST automatically reset crash count to 1!
		const bumpedVersionTracker = new BootCrashTracker(dataDir, { appVersion: "1.15.0", gitCommit: "aaaa111" });
		expect(bumpedVersionTracker.recordBootAttempt(t0 + 15_000)).toEqual({
			crashLoopDetected: false,
			crashCount: 1,
		});

		// Second crash on 1.15.0 increments normally -> crashCount: 2
		expect(bumpedVersionTracker.recordBootAttempt(t0 + 20_000)).toEqual({
			crashLoopDetected: false,
			crashCount: 2,
		});

		// New gitCommit on same appVersion -> ALSO resets crash count to 1!
		const bumpedCommitTracker = new BootCrashTracker(dataDir, { appVersion: "1.15.0", gitCommit: "bbbb222" });
		expect(bumpedCommitTracker.recordBootAttempt(t0 + 25_000)).toEqual({
			crashLoopDetected: false,
			crashCount: 1,
		});

		// Safe Mode /health exposes upgradeStatus and immediately surfaces non-zero upgrade.sh failure!
		const dbPath = path.join(dir, "bot-host.db");
		const adminToken = "safe-mode-upgrade-status-tok";
		createFutureSchemaDb(dbPath, 999, adminToken);
		const prevUpgradeCmd = process.env.OMP_BOT_UPGRADE_CMD;
		process.env.OMP_BOT_UPGRADE_CMD = "echo 'tar extraction failed: disk full' >&2; exit 2";
		cleanups.push(() => {
			if (prevUpgradeCmd === undefined) delete process.env.OMP_BOT_UPGRADE_CMD;
			else process.env.OMP_BOT_UPGRADE_CMD = prevUpgradeCmd;
		});

		let latestStatus: {
			status: "idle" | "running" | "failed";
			state: "idle" | "running" | "failed" | "succeeded";
			error?: string | null;
			updatedAt: number;
		} | null = null;
		let serverRef: BotHostSafeModeServer | null = null;
		const onUpgrade = resolveSafeModeUpgradeCallback({
			hostBackend: "native",
			dataDir,
			crashTracker: bumpedCommitTracker,
			onStatusChange: st => {
				latestStatus = st;
				serverRef?.setUpgradeStatus(st);
			},
		});
		expect(onUpgrade).toBeDefined();

		const safeServer = new BotHostSafeModeServer({
			safeModeReason: "Schema newer than binary",
			dbPath,
			dbSchemaVersion: 999,
			crashCount: 1,
			hostBackend: "native",
			onUpgrade,
		});
		serverRef = safeServer;
		const httpServer = safeServer.start(0, "127.0.0.1");
		cleanups.push(() => safeServer.stop());
		const baseUrl = `http://127.0.0.1:${httpServer.port}`;

		// Initially idle
		const initHealth = (await (await fetch(`${baseUrl}/health`)).json()) as {
			upgradeStatus?: { status: string; state: string; error?: string | null };
		};
		expect(initHealth.upgradeStatus?.state).toBe("idle");
		expect(initHealth.upgradeStatus?.status).toBe("idle");

		// Trigger upgrade -> script exits 2 -> GET /health immediately reports failed with error tail!
		const trigRes = await fetch(`${baseUrl}/api/host/upgrade`, {
			method: "POST",
			headers: { authorization: `Bearer ${adminToken}` },
		});
		expect(trigRes.status).toBe(200);

		const deadline = Date.now() + 4_000;
		let finalHealth: {
			upgradeStatus?: { status: string; state: string; error?: string | null; updatedAt?: number };
		} = {};
		while (Date.now() < deadline) {
			finalHealth = (await (await fetch(`${baseUrl}/health`)).json()) as typeof finalHealth;
			if (finalHealth.upgradeStatus?.state === "failed") break;
			await Bun.sleep(25);
		}
		expect(finalHealth.upgradeStatus?.state).toBe("failed");
		expect(finalHealth.upgradeStatus?.status).toBe("failed");
		expect(finalHealth.upgradeStatus?.error).toContain("tar extraction failed: disk full");
		expect(typeof finalHealth.upgradeStatus?.updatedAt).toBe("number");
		expect(latestStatus).not.toBeNull();
	});
});
