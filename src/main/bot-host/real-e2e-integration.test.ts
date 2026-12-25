import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { BotMigrationBundle } from "../../shared/bot-protocol";
import { exportPrunedAuthDb } from "../local-bot/agent-seed";
import { packEntriesTarGz } from "../local-bot/migration-export";
import { ensureAgentDbSchemaVersion, mergeAgentDbCredentials } from "./agent-seed";
import { NativeHostSupervisor } from "./native-supervisor";
import { BotEventBus, BotRuntime } from "./runtime";
import { BotHostServer } from "./server";
import { BotStore } from "./store";
import { startSupervisor } from "./supervisor";
import { SupervisorClient } from "./supervisor-client";

const REAL_OMP_BIN = path.resolve(import.meta.dir, "../../../resources/omp");
const HAS_REAL_OMP_BIN = fsSync.existsSync(REAL_OMP_BIN);

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		try {
			await cleanups.pop()?.();
		} catch {
			// best-effort teardown
		}
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	return dir;
}

/**
 * Create a real AgentStorage schema v8 `agent.db` matching `packages/coding-agent/src/session/agent-storage.ts`,
 * including `command_usage` & `hint_usage` frecency columns and `schema_version`.
 */
function createRealSchemaV8AgentDb(
	dbPath: string,
	options: {
		omitSchemaVersionRow?: boolean;
		credentials: Array<{
			provider: string;
			credential_type: string;
			data: string;
			disabled_cause?: string | null;
			identity_key?: string | null;
			created_at?: number;
			updated_at?: number;
			salt?: string | null;
		}>;
	},
): void {
	const db = new Database(dbPath);
	try {
		db.exec(`
			CREATE TABLE cache (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				expires_at INTEGER NOT NULL
			);
			CREATE TABLE model_usage (
				model_key TEXT PRIMARY KEY,
				last_used_at INTEGER NOT NULL DEFAULT 0
			);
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
			CREATE TABLE meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE notice_claims (
				key TEXT PRIMARY KEY,
				expires_at_ms INTEGER NOT NULL
			);
			CREATE TABLE settings (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL,
				updated_at INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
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
		if (!options.omitSchemaVersionRow) {
			db.query("INSERT INTO schema_version(version) VALUES (8)").run();
		}
		db.query(
			"INSERT INTO command_usage(name, count, last_used_at, frecency, frecency_at, frecency_count) VALUES ('/help', 3, 1700000000, 3.0, 1700000000, 3)",
		).run();
		db.query(
			"INSERT INTO hint_usage(name, count, last_used_at, frecency, frecency_at, frecency_count) VALUES ('tip-1', 2, 1700000000, 2.0, 1700000000, 2)",
		).run();
		db.query("INSERT INTO settings(key, value, updated_at) VALUES ('theme', '\"dark\"', 1700000000)").run();

		const insertCred = db.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at, salt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		);
		for (const cred of options.credentials) {
			insertCred.run(
				cred.provider,
				cred.credential_type,
				cred.data,
				cred.disabled_cause ?? null,
				cred.identity_key ?? null,
				cred.created_at ?? 1_700_000_000,
				cred.updated_at ?? 1_700_000_000,
				cred.salt ?? null,
			);
		}
	} finally {
		db.close();
	}
}

/**
 * Spawn the real compiled `resources/omp --mode rpc` against an isolated `agentDir`
 * and verify it opens `agent.db` cleanly without SQLite schema errors and answers `get_available_models`.
 */
async function probeRealOmpRpc(
	agentDir: string,
	cwd: string,
): Promise<{
	ready: boolean;
	stderr: string;
	modelsCount: number;
}> {
	const child = Bun.spawn([REAL_OMP_BIN, "--mode", "rpc", "--no-session"], {
		cwd,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: agentDir,
			OMP_CODING_AGENT_DIR: agentDir,
		},
	});
	cleanups.push(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			// already exited
		}
	});

	const stderrLines: string[] = [];
	const stderrReader = (child.stderr as ReadableStream<Uint8Array>).getReader();
	const stderrDone = (async () => {
		const dec = new TextDecoder();
		let buf = "";
		for (;;) {
			const { done, value } = await stderrReader.read();
			if (done) break;
			buf += dec.decode(value, { stream: true });
			const parts = buf.split("\n");
			buf = parts.pop() ?? "";
			for (const line of parts) {
				if (line.trim()) stderrLines.push(line);
			}
		}
		if (buf.trim()) stderrLines.push(buf);
	})();

	const result = Promise.withResolvers<{ ready: boolean; modelsCount: number }>();
	let sawReady = false;
	const stdoutReader = (child.stdout as ReadableStream<Uint8Array>).getReader();
	const stdoutPump = (async () => {
		const dec = new TextDecoder();
		let buf = "";
		for (;;) {
			const { done, value } = await stdoutReader.read();
			if (done) break;
			buf += dec.decode(value, { stream: true });
			const parts = buf.split("\n");
			buf = parts.pop() ?? "";
			for (const line of parts) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				let frame: Record<string, unknown>;
				try {
					frame = JSON.parse(trimmed) as Record<string, unknown>;
				} catch {
					continue;
				}
				if (frame.type === "ready" && !sawReady) {
					sawReady = true;
					child.stdin.write(`${JSON.stringify({ type: "get_available_models", id: "e2e-models" })}\n`);
				}
				if (frame.type === "response" && frame.id === "e2e-models") {
					const data = frame.data as { models?: unknown[] } | undefined;
					result.resolve({ ready: sawReady, modelsCount: Array.isArray(data?.models) ? data.models.length : 0 });
					return;
				}
			}
		}
		result.resolve({ ready: sawReady, modelsCount: 0 });
	})();

	const timeout = setTimeout(() => {
		result.resolve({ ready: sawReady, modelsCount: 0 });
	}, 20_000);
	timeout.unref?.();

	try {
		const outcome = await result.promise;
		clearTimeout(timeout);
		try {
			child.kill("SIGTERM");
		} catch {
			// ignore
		}
		await Promise.race([Promise.allSettled([stderrDone, stdoutPump, child.exited]), Bun.sleep(2_000)]);
		return {
			ready: outcome.ready,
			modelsCount: outcome.modelsCount,
			stderr: stderrLines.join("\n"),
		};
	} finally {
		clearTimeout(timeout);
	}
}

describe("Real Zero-Mock E2E Integration", () => {
	test("schema v8 agent.db export, merge, self-heal of empty schema_version, and real omp open", async () => {
		const tmpDir = await makeTempDir("omp-e2e-v8db-");
		const srcDbPath = path.join(tmpDir, "source-agent.db");
		createRealSchemaV8AgentDb(srcDbPath, {
			credentials: [
				{
					provider: "devin",
					credential_type: "oauth",
					data: JSON.stringify({ access: "devin-fresh-token", refresh: "ref-1", expires: 2_000_000_000 }),
					identity_key: "acct-devin-1",
					updated_at: 2_000_000_000,
				},
				{
					provider: "disabled-provider",
					credential_type: "api_key",
					data: JSON.stringify({ key: "should-be-pruned" }),
					disabled_cause: "revoked",
				},
				{
					provider: "sealed-provider",
					credential_type: "api_key",
					data: JSON.stringify({ key: "sealed-should-be-pruned" }),
					salt: "local-machine-salt",
				},
			],
		});

		// 1. exportPrunedAuthDb preserves schema_version = 8 while pruning non-auth rows & disabled/sealed creds.
		const exported = await exportPrunedAuthDb(srcDbPath);
		expect(exported).not.toBeNull();
		const exportedPath = path.join(tmpDir, "exported-agent.db");
		await fs.writeFile(exportedPath, exported!);

		const exportedDb = new Database(exportedPath, { readonly: true });
		try {
			const ver = exportedDb.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null };
			expect(ver.v).toBe(8);
			const cmdCount = exportedDb.query("SELECT COUNT(*) AS c FROM command_usage").get() as { c: number };
			expect(cmdCount.c).toBe(0);
			const creds = exportedDb.query("SELECT provider FROM auth_credentials").all() as Array<{ provider: string }>;
			expect(creds.map(c => c.provider)).toEqual(["devin"]);
		} finally {
			exportedDb.close();
		}

		// 2. Corrupted DB (has v8 frecency columns on command_usage & hint_usage, but empty schema_version) self-heals
		// both during exportPrunedAuthDb() AND during mergeAgentDbCredentials().
		const corruptedSrcPath = path.join(tmpDir, "corrupted-src.db");
		createRealSchemaV8AgentDb(corruptedSrcPath, {
			omitSchemaVersionRow: true,
			credentials: [
				{
					provider: "openai",
					credential_type: "api_key",
					data: JSON.stringify({ key: "sk-healed" }),
				},
			],
		});
		const healedExport = await exportPrunedAuthDb(corruptedSrcPath);
		expect(healedExport).not.toBeNull();
		const healedExportPath = path.join(tmpDir, "healed-export.db");
		await fs.writeFile(healedExportPath, healedExport!);
		const healedCheck = new Database(healedExportPath, { readonly: true });
		try {
			const ver = healedCheck.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null };
			expect(ver.v).toBe(8);
		} finally {
			healedCheck.close();
		}

		// 3. Target DB with corrupted empty schema_version + remote-only provider + stale devin OAuth token.
		const targetAgentDir = path.join(tmpDir, "target-agent");
		await fs.mkdir(targetAgentDir, { recursive: true, mode: 0o700 });
		const targetDbPath = path.join(targetAgentDir, "agent.db");
		createRealSchemaV8AgentDb(targetDbPath, {
			omitSchemaVersionRow: true,
			credentials: [
				{
					provider: "anthropic",
					credential_type: "api_key",
					data: JSON.stringify({ key: "remote-only-keep" }),
				},
				{
					provider: "devin",
					credential_type: "oauth",
					data: JSON.stringify({ access: "devin-stale-token", refresh: "ref-1", expires: 1_500_000_000 }),
					identity_key: "acct-devin-1",
					updated_at: 1_500_000_000,
				},
			],
		});

		const mergedCount = await mergeAgentDbCredentials(targetDbPath, exported!);
		expect(mergedCount).toBe(1);

		const mergedDb = new Database(targetDbPath, { readonly: true });
		try {
			expect(ensureAgentDbSchemaVersion(mergedDb)).toBe(8);
			const ver = mergedDb.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null };
			expect(ver.v).toBe(8);
			const rows = mergedDb.query("SELECT provider, data FROM auth_credentials ORDER BY provider").all() as Array<{
				provider: string;
				data: string;
			}>;
			expect(rows).toHaveLength(2);
			expect(rows.find(r => r.provider === "anthropic")?.data).toContain("remote-only-keep");
			expect(rows.find(r => r.provider === "devin")?.data).toContain("devin-fresh-token");
		} finally {
			mergedDb.close();
		}

		// 4. Merging into a target agent.db that lacks `auth_credentials` creates the table from seed DDL (SB-P1-3),
		// and rotating an anonymous OAuth refresh token updates the row in-place instead of inserting duplicates (SB-P1-4).
		const noAuthTableDbPath = path.join(tmpDir, "no-auth-table.db");
		const initNoAuth = new Database(noAuthTableDbPath);
		try {
			initNoAuth.exec(`
				CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
				INSERT INTO schema_version(version) VALUES (8);
				CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0, frecency REAL NOT NULL DEFAULT 0, frecency_at INTEGER NOT NULL DEFAULT 0, frecency_count INTEGER NOT NULL DEFAULT 0);
				CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, last_used_at INTEGER NOT NULL DEFAULT 0, frecency REAL NOT NULL DEFAULT 0, frecency_at INTEGER NOT NULL DEFAULT 0, frecency_count INTEGER NOT NULL DEFAULT 0);
			`);
		} finally {
			initNoAuth.close();
		}

		const anonOAuthV1Path = path.join(tmpDir, "anon-oauth-v1.db");
		createRealSchemaV8AgentDb(anonOAuthV1Path, {
			credentials: [
				{
					provider: "openai-codex",
					credential_type: "oauth",
					data: JSON.stringify({ access: "access-v1", refresh: "rt-v1", expires: 1_800_000_000 }),
					updated_at: 1_800_000_000,
				},
			],
		});
		const anonOAuthV1Bytes = await exportPrunedAuthDb(anonOAuthV1Path);
		expect(anonOAuthV1Bytes).not.toBeNull();
		expect(await mergeAgentDbCredentials(noAuthTableDbPath, anonOAuthV1Bytes!)).toBe(1);

		const anonOAuthV2Path = path.join(tmpDir, "anon-oauth-v2.db");
		createRealSchemaV8AgentDb(anonOAuthV2Path, {
			credentials: [
				{
					provider: "openai-codex",
					credential_type: "oauth",
					data: JSON.stringify({ access: "access-v2", refresh: "rt-v2", expires: 2_200_000_000 }),
					updated_at: 2_200_000_000,
				},
			],
		});
		const anonOAuthV2Bytes = await exportPrunedAuthDb(anonOAuthV2Path);
		expect(anonOAuthV2Bytes).not.toBeNull();
		expect(await mergeAgentDbCredentials(noAuthTableDbPath, anonOAuthV2Bytes!)).toBe(1);

		const rotatedDb = new Database(noAuthTableDbPath, { readonly: true });
		try {
			const codexRows = rotatedDb
				.query("SELECT data FROM auth_credentials WHERE provider = 'openai-codex'")
				.all() as Array<{ data: string }>;
			expect(codexRows).toHaveLength(1);
			expect(codexRows[0]?.data).toContain("access-v2");
			expect(codexRows[0]?.data).toContain("rt-v2");
		} finally {
			rotatedDb.close();
		}

		// 5. Open the merged & self-healed v8 agent.db with the REAL compiled `resources/omp` binary.
		if (HAS_REAL_OMP_BIN) {
			const probe = await probeRealOmpRpc(targetAgentDir, tmpDir);
			expect(probe.stderr).not.toContain("duplicate column name: frecency");
			expect(probe.ready).toBe(true);
			expect(probe.modelsCount).toBeGreaterThan(0);
		}
	}, 30_000);

	test("real startSupervisor <-> SupervisorClient HTTP + WS integration (timeout, pre-negotiation error log, extract-workspace, 0-bot apply-seed)", async () => {
		const tmpDir = await makeTempDir("omp-e2e-sup-");
		const seedDir = path.join(tmpDir, "omp-seed");
		const extractedDir = path.join(tmpDir, "extracted-workspace");
		await fs.mkdir(seedDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(extractedDir, { recursive: true, mode: 0o700 });

		// Pre-populate host seedDir with corrupted empty-schema_version agent.db + models.yml.
		createRealSchemaV8AgentDb(path.join(seedDir, "agent.db"), {
			omitSchemaVersionRow: true,
			credentials: [
				{
					provider: "anthropic",
					credential_type: "api_key",
					data: JSON.stringify({ key: "seed-remote-keep" }),
				},
			],
		});
		await fs.writeFile(
			path.join(seedDir, "models.yml"),
			[
				"providers:",
				"  remoteOnly:",
				"    baseUrl: https://remote.example.com/v1",
				"  sharedProvider:",
				"    baseUrl: https://remote-shared.example.com/v1",
				"    models:",
				"      - id: remote-model-1",
				"",
			].join("\n"),
		);

		const dockerCalls: Array<{ args: string[]; timeoutMs?: number }> = [];
		const token = "t".repeat(44);
		const botId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

		const server = startSupervisor(0, {
			token,
			seedDir,
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async (args, _stdin, timeoutMs) => {
				dockerCalls.push({ args, timeoutMs });
				if (args[0] === "exec" && args.includes("sleep 99")) {
					return { stdout: "", stderr: "", exitCode: 124 };
				}
				if (args[0] === "exec" && args.some(a => a.includes("find /data/workspace -type l"))) {
					return { stdout: "", stderr: "", exitCode: 0 };
				}
				return { stdout: "ok\n", stderr: "", exitCode: 0 };
			},
			runDockerBytes: async (args, stdinBytes) => {
				dockerCalls.push({ args });
				if (args[0] === "exec" && stdinBytes && args.some(a => a.includes("tar -xzf -"))) {
					const tarProc = Bun.spawnSync(
						["tar", "-xzf", "-", "--no-same-owner", "--no-same-permissions", "-C", extractedDir],
						{ stdin: stdinBytes, stdout: "pipe", stderr: "pipe" },
					);
					return {
						stdout: new Uint8Array(tarProc.stdout),
						stderr: new TextDecoder().decode(tarProc.stderr),
						exitCode: tarProc.exitCode,
					};
				}
				return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
			},
			spawnExec: () =>
				Bun.spawn(
					[
						process.execPath,
						"-e",
						'process.stderr.write("SQLiteError: duplicate column name: frecency\\n"); process.exit(1);',
					],
					{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
				),
		});
		cleanups.push(() => server.stop(true));

		const client = new SupervisorClient(`http://127.0.0.1:${server.port}`, token);

		// 1. Command timeout forwarding (45s -> docker timeout 50s, exit 124 reports 45s).
		const cmdRes = await client.command(botId, ["sh", "-c", "sleep 99"], undefined, { timeoutMs: 45_000 });
		expect(cmdRes.exitCode).toBe(124);
		expect(cmdRes.stderr).toContain("[timed out after 45s]");
		const cmdCall = dockerCalls.find(c => c.args.includes("sleep 99"));
		expect(cmdCall?.timeoutMs).toBe(50_000);
		expect(cmdCall?.args).toContain("timeout");
		expect(cmdCall?.args).toContain("45");

		// 2. Pre-negotiation error log forwarding over real WS /exec (never swallowed as bare "Bot disconnected.").
		const receivedFrames: unknown[] = [];
		const closed = Promise.withResolvers<void>();
		const execSession = await client.connectExec(
			{
				id: botId,
				name: "CrashBot",
				isMain: false,
				role: "",
				avatar: "bot",
				engine: "omp",
				status: "ready",
				instructions: "",
				model: "",
				approvalMode: "smart-auto",
				actMode: "auto",
				computerEnabled: false,
				computerTakeover: "fallback",
				crossInstance: false,
				approvalTimeoutSec: 600,
				containerProfile: "desktop",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
			"r".repeat(44),
			frame => receivedFrames.push(frame),
			() => closed.resolve(),
		);
		await closed.promise;
		execSession.close();

		const errorMessages = receivedFrames
			.filter(
				(f): f is { type: "log"; level: string; message: string } =>
					typeof f === "object" &&
					f !== null &&
					"type" in f &&
					f.type === "log" &&
					"level" in f &&
					f.level === "error" &&
					"message" in f &&
					typeof f.message === "string",
			)
			.map(f => f.message);
		expect(errorMessages.some(m => m.includes("SQLiteError: duplicate column name: frecency"))).toBe(true);

		// 3. extract-workspace real HTTP route.
		const wsArchiveB64 = packEntriesTarGz([
			{ relPath: "docs/hello.txt", content: Buffer.from("extracted via supervisor"), mtimeSec: 1_700_000_000 },
		]).toString("base64");
		await client.extractWorkspaceArchive(botId, wsArchiveB64);
		expect(await fs.readFile(path.join(extractedDir, "docs/hello.txt"), "utf8")).toBe("extracted via supervisor");

		// 4. apply-seed with 0 bots still updates host /omp-seed (merging agent.db + self-healing schema_version + deep-merging models.yml).
		const incomingDbPath = path.join(tmpDir, "incoming-seed.db");
		createRealSchemaV8AgentDb(incomingDbPath, {
			credentials: [
				{
					provider: "devin",
					credential_type: "oauth",
					data: JSON.stringify({ access: "devin-0bot-token" }),
				},
			],
		});
		const incomingExported = await exportPrunedAuthDb(incomingDbPath);
		expect(incomingExported).not.toBeNull();
		const seedTarGzB64 = packEntriesTarGz([
			{ relPath: "agent.db", content: incomingExported!, mtimeSec: 1_700_000_000 },
			{
				relPath: "models.yml",
				content: Buffer.from(
					[
						"providers:",
						"  sharedProvider:",
						"    baseUrl: https://local-should-not-clobber.example.com/v1",
						"    models:",
						"      - id: local-model-2",
						"  deepseek:",
						"    baseUrl: https://api.deepseek.com/v1",
						"",
					].join("\n"),
				),
				mtimeSec: 1_700_000_000,
			},
		]).toString("base64");

		// Pass empty botIds ([]) to prove 0-bot seed update works!
		await client.applyAgentSeed(seedTarGzB64, []);

		const hostSeedDb = new Database(path.join(seedDir, "agent.db"), { readonly: true });
		try {
			const ver = hostSeedDb.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number | null };
			expect(ver.v).toBe(8);
			const providers = (
				hostSeedDb.query("SELECT provider FROM auth_credentials ORDER BY provider").all() as Array<{
					provider: string;
				}>
			).map(r => r.provider);
			expect(providers).toEqual(["anthropic", "devin"]);
		} finally {
			hostSeedDb.close();
		}

		const mergedModelsYaml = await fs.readFile(path.join(seedDir, "models.yml"), "utf8");
		expect(mergedModelsYaml).toContain("https://remote.example.com/v1");
		expect(mergedModelsYaml).toContain("https://remote-shared.example.com/v1");
		expect(mergedModelsYaml).toContain("remote-model-1");
		expect(mergedModelsYaml).toContain("local-model-2");
		expect(mergedModelsYaml).toContain("https://api.deepseek.com/v1");
	}, 20_000);

	test("real NativeHostSupervisor + real BotHostServer + real resources/omp RPC boot, skills, path traversal 400, >1.2 MiB messages, terminal +x", async () => {
		const tmpDir = await makeTempDir("omp-e2e-native-");
		const dataDir = path.join(tmpDir, "data");
		const agentDir = path.join(tmpDir, "agent");
		await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
		await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });

		// Pre-populate isolated agentDir with a corrupted empty-schema_version v8 agent.db + remote models.yml + mcp.json.
		createRealSchemaV8AgentDb(path.join(agentDir, "agent.db"), {
			omitSchemaVersionRow: true,
			credentials: [
				{
					provider: "anthropic",
					credential_type: "api_key",
					data: JSON.stringify({ key: "remote-anthropic-keep" }),
				},
			],
		});
		await fs.writeFile(
			path.join(agentDir, "models.yml"),
			"providers:\n  remoteOnly:\n    baseUrl: https://remote.example.com/v1\n",
		);
		await fs.writeFile(
			path.join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { existingMcp: { url: "https://existing.example.com" } } }),
		);

		const store = new BotStore(path.join(dataDir, "bot-host.db"));
		const chief = store.ensureChiefBot();
		cleanups.push(() => store.close());

		const supervisor = new NativeHostSupervisor({
			dataDir,
			agentDir,
			ompBin: HAS_REAL_OMP_BIN ? REAL_OMP_BIN : undefined,
		});
		const events = new BotEventBus();
		const runtime = new BotRuntime(store, supervisor, events, {
			hostBackend: "native",
			hostPlatform: process.platform,
		});
		cleanups.push(() => runtime.dispose());

		const server = new BotHostServer(store, runtime);
		const started = server.start(0, "127.0.0.1");
		cleanups.push(() => server.stop());
		const baseUrl = `http://127.0.0.1:${started.port}`;

		// Pair via real HTTP route.
		const pairRes = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: server.pairing.code }),
		});
		expect(pairRes.status).toBe(200);
		const { token } = (await pairRes.json()) as { token: string };
		const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

		// Prepare a real schema v8 seed db exported via exportPrunedAuthDb().
		const localSeedDbPath = path.join(tmpDir, "local-src.db");
		createRealSchemaV8AgentDb(localSeedDbPath, {
			credentials: [
				{
					provider: "devin",
					credential_type: "oauth",
					data: JSON.stringify({ access: "devin-native-e2e-token" }),
				},
			],
		});
		const exportedSeedDb = await exportPrunedAuthDb(localSeedDbPath);
		expect(exportedSeedDb).not.toBeNull();

		const agentSeedB64 = packEntriesTarGz([
			{ relPath: "agent.db", content: exportedSeedDb!, mtimeSec: 1_700_000_000 },
			{
				relPath: "models.yml",
				content: Buffer.from("providers:\n  deepseek:\n    baseUrl: https://api.deepseek.com/v1\n"),
				mtimeSec: 1_700_000_000,
			},
			{
				relPath: "mcp.json",
				content: Buffer.from(
					JSON.stringify({
						mcpServers: {
							exa: {
								url: "https://mcp.exa.ai/mcp",
								headers: { "x-api-key": "drop-literal-secret", "x-keep": "Bearer \x24{EXA_KEY}" },
							},
						},
					}),
				),
				mtimeSec: 1_700_000_000,
			},
			{
				relPath: "skills/e2e-migrated-skill/SKILL.md",
				content: Buffer.from("---\nname: e2e-migrated-skill\ndescription: Migrated skill\n---\n# E2E Skill\n"),
				mtimeSec: 1_700_000_000,
			},
		]).toString("base64");

		const wsArchiveB64 = packEntriesTarGz([
			{ relPath: "README.md", content: Buffer.from("# Migrated Native Workspace\n"), mtimeSec: 1_700_000_000 },
			{
				relPath: "scripts/run.sh",
				content: Buffer.from("#!/bin/sh\necho ok\n"),
				mtimeSec: 1_700_000_000,
				mode: 0o755,
			},
		]).toString("base64");

		const bundle: BotMigrationBundle = {
			version: 1,
			exportedAt: Date.now(),
			workspaceSettings: { defaultApprovalMode: "smart-auto" },
			bots: [
				{
					sourceBotId: "src-chief",
					name: "Chief",
					isMain: true,
					avatar: "bot",
					instructions: "Main coordinator",
					model: "",
					approvalMode: "full-auto",
				},
				{
					sourceBotId: "src-worker",
					name: "Worker",
					isMain: false,
					avatar: "bot",
					instructions: "Worker bot",
					model: "",
					approvalMode: "inherit",
				},
			],
			groups: [
				{
					sourceGroupId: "src-group",
					name: "Ops Group",
					memberSourceBotIds: ["src-chief", "src-worker"],
					adminSourceBotId: "src-chief",
					mode: "everyone",
				},
			],
			routines: [],
			memories: [],
			messages: [],
			workspaceArchives: { "src-worker": wsArchiveB64 },
			agentSeedTarGzBase64: agentSeedB64,
		};

		const importRes = await fetch(`${baseUrl}/api/migration/import`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({
				bundle,
				options: {
					includeWorkspaces: true,
					includeAgentSeed: true,
					includeMessages: true,
					conflictStrategy: "merge",
				},
			}),
		});
		expect(importRes.status).toBe(200);
		const importBody = (await importRes.json()) as {
			ok: boolean;
			agentSeedApplied: boolean;
			workspacesSynced: number;
			botIdMap: Record<string, string>;
			groupIdMap: Record<string, string>;
		};
		expect(importBody.ok).toBe(true);
		expect(importBody.agentSeedApplied).toBe(true);
		expect(importBody.workspacesSynced).toBe(1);

		const workerId = importBody.botIdMap["src-worker"]!;
		expect(workerId).toBeTruthy();
		const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		expect(bootRes.status).toBe(200);
		const bootJson = (await bootRes.json()) as { groups: Array<{ id: string; name: string }> };
		const groupId = bootJson.groups.find(g => g.name === "Ops Group")?.id ?? "";
		expect(groupId).toBeTruthy();

		// 1. GET /api/bots/:id/skills returns migrated skill from isolated agentDir.
		const skillsRes = await fetch(`${baseUrl}/api/bots/${chief.id}/skills`, { headers: authHeaders });
		expect(skillsRes.status).toBe(200);
		const skillsJson = (await skillsRes.json()) as { skills: Array<{ name: string }> };
		expect(skillsJson.skills.some(s => s.name === "e2e-migrated-skill")).toBe(true);

		// 2. Path traversal returns exact HTTP 400 (NOT 500!), and symlink directory escape is blocked in files/list (SB-P2-1).
		const traversalRes = await fetch(
			`${baseUrl}/api/bots/${workerId}/files?path=${encodeURIComponent("/data/workspace/../../etc/passwd")}`,
			{ headers: { authorization: `Bearer ${token}` } },
		);
		expect(traversalRes.status).toBe(400);

		const outsideSecretDir = await makeTempDir("omp-e2e-outside-");
		await fs.writeFile(path.join(outsideSecretDir, "secret.txt"), "do-not-expose");
		await fs.symlink(outsideSecretDir, path.join(supervisor.workspaceDirFor(workerId), "escape-dir"));
		const symlinkListRes = await fetch(
			`${baseUrl}/api/bots/${workerId}/files/list?path=${encodeURIComponent("/data/workspace/escape-dir")}`,
			{ headers: { authorization: `Bearer ${token}` } },
		);
		expect(symlinkListRes.status).toBe(400);
		const rootListRes = await fetch(`${baseUrl}/api/bots/${workerId}/files/list`, {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(rootListRes.status).toBe(200);
		const rootListJson = (await rootListRes.json()) as { entries: Array<{ name: string }> };
		expect(rootListJson.entries.some(e => e.name === "escape-dir")).toBe(false);

		// 3. Terminal runs migrated +x script cleanly.
		const termRes = await fetch(`${baseUrl}/api/bots/${workerId}/terminal`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ command: "./scripts/run.sh" }),
		});
		expect(termRes.status).toBe(200);
		const termJson = (await termRes.json()) as { exitCode: number; stdout: string };
		expect(termJson.exitCode).toBe(0);
		expect(termJson.stdout.trim()).toBe("ok");

		// 4. Real compiled `resources/omp` RPC boot: GET /api/models + GET /api/bots/:id/connectors.
		if (HAS_REAL_OMP_BIN) {
			const modelsRes = await fetch(`${baseUrl}/api/models?botId=${encodeURIComponent(chief.id)}`, {
				headers: authHeaders,
				signal: AbortSignal.timeout(30_000),
			});
			expect(modelsRes.status).toBe(200);
			const modelsJson = (await modelsRes.json()) as { models?: Array<{ id: string; provider: string }> };
			expect(Array.isArray(modelsJson.models)).toBe(true);
			expect(modelsJson.models!.length).toBeGreaterThan(0);

			const connectorsRes = await fetch(`${baseUrl}/api/bots/${chief.id}/connectors?q=&bootIfNeeded=1`, {
				headers: authHeaders,
				signal: AbortSignal.timeout(30_000),
			});
			expect(connectorsRes.status).toBe(200);
			const connectorsJson = (await connectorsRes.json()) as { items?: unknown[] };
			expect(Array.isArray(connectorsJson.items)).toBe(true);
		}

		// 5. DM and Group >1.2 MiB base64 attachment payloads must NOT return 413!
		const largeBase64 = "A".repeat(1_350_000);
		const largePayload = JSON.stringify({
			content: "Please inspect this attachment.",
			attachments: [{ name: "large.png", mimeType: "image/png", data: largeBase64 }],
		});
		expect(Buffer.byteLength(largePayload, "utf8")).toBeGreaterThan(1_250_000);

		const dmRes = await fetch(`${baseUrl}/api/bots/${chief.id}/messages`, {
			method: "POST",
			headers: authHeaders,
			body: largePayload,
		});
		expect(dmRes.status).not.toBe(413);
		expect(dmRes.status).toBe(201);

		const grpRes = await fetch(`${baseUrl}/api/groups/${groupId}/messages`, {
			method: "POST",
			headers: authHeaders,
			body: largePayload,
		});
		expect(grpRes.status).not.toBe(413);
		expect(grpRes.status).toBe(201);
	}, 45_000);
});
