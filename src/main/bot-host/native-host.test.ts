import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { BOT_HOST_APP_VERSION } from "../../shared/bot-host-version";
import type { BotMigrationBundle } from "../../shared/bot-protocol";
import { packEntriesTarGz } from "../local-bot/migration-export";
import { type ComputerCommandRunner, ComputerToolExecutor } from "./computer-tools";
import { readBotHostBuildInfo } from "./host-build-info";
import { NativeHostSupervisor, rewriteVirtualPathsInShellScript, validateNativeWorkDir } from "./native-supervisor";
import { BotEventBus, BotRuntime } from "./runtime";
import { buildSafeTarGz, parseSafeTarGz } from "./safe-tar";
import { BotHostServer } from "./server";
import { BotStore } from "./store";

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

describe("NativeHostSupervisor & Native Desktop Tools", () => {
	test("provisions workspaces without Docker, returns relative paths, and blocks symlink/dot escapes", async () => {
		const dataDir = await makeTempDir("omp-native-data-");
		const agentDir = await makeTempDir("omp-native-agent-");
		const sup = new NativeHostSupervisor({ dataDir, agentDir, platform: "darwin" });

		const botId = "11111111-1111-4111-8111-111111111111";
		expect((await sup.getContainer(botId)).state).toBe("missing");

		const created = await sup.startContainer(botId);
		expect(created.state).toBe("running");
		expect(created.image).toBe("native-host-darwin");

		await sup.writeFile(botId, "/data/workspace/notes/hello.txt", new TextEncoder().encode("hello native"));
		const read = await sup.readFile(botId, "/data/workspace/notes/hello.txt");
		expect(new TextDecoder().decode(read)).toBe("hello native");

		// Workspace listings must return relative paths (matching Docker supervisor).
		const entries = await sup.listFiles(botId, "/data/workspace");
		expect(entries.some(e => e.name === "notes" && e.path === "notes" && e.kind === "dir")).toBe(true);
		const nestedEntries = await sup.listFiles(botId, "/data/workspace/notes");
		expect(nestedEntries[0]?.path).toBe("notes/hello.txt");

		// Path traversal & invalid botId "." must be rejected.
		await expect(sup.readFile(botId, "/etc/passwd")).rejects.toThrow();
		await expect(sup.readFile(botId, "/data/workspace/../../etc/passwd")).rejects.toThrow();
		await expect(sup.deleteContainer(".")).rejects.toThrow(/Invalid bot id/);

		// Symlink file escape and symlink mkdir escape must both be rejected before creating outside dirs.
		const wsDir = sup.workspaceDirFor(botId);
		const outsideDir = await makeTempDir("omp-native-outside-");
		const outsideFile = path.join(outsideDir, "secret.txt");
		await fs.writeFile(outsideFile, "top-secret");
		await fs.symlink(outsideFile, path.join(wsDir, "escape.txt"));
		await fs.symlink(outsideDir, path.join(wsDir, "escape-dir"));
		await expect(sup.readFile(botId, "/data/workspace/escape.txt")).rejects.toThrow(/symlink|Not a regular file/i);
		await expect(
			sup.writeFile(botId, "/data/workspace/escape-dir/newsub/pwn.txt", new TextEncoder().encode("bad")),
		).rejects.toThrow(/symlink/i);
		await expect(fs.stat(path.join(outsideDir, "newsub"))).rejects.toThrow();

		// Recursive session listing finds nested .jsonl files.
		const sessDir = sup.sessionDirFor(botId);
		await fs.mkdir(path.join(sessDir, "nested"), { recursive: true });
		await fs.writeFile(path.join(sessDir, "nested", "s1.jsonl"), '{"type":"message"}\n');
		const sessions = await sup.listSessionFiles(botId);
		expect(sessions.some(s => s.path === "/data/.omp/agent/sessions/nested/s1.jsonl")).toBe(true);

		const stats = await sup.getContainerStats(botId);
		expect(stats.botId).toBe(botId);
		expect(stats.memoryLimitMb).toBeGreaterThan(0);

		const stopped = await sup.stopContainer(botId);
		expect(stopped.state).toBe("stopped");
	});

	test("extracts valid archives, preserves remote auth on seed merge, and blocks traversal/bombs/symlinks", async () => {
		const dataDir = await makeTempDir("omp-native-tar-");
		const agentDir = await makeTempDir("omp-native-agent-tar-");
		const sup = new NativeHostSupervisor({ dataDir, agentDir, platform: "darwin" });
		const botId = "22222222-2222-4222-8222-222222222222";

		// Existing remote auth.json keys must NOT be overwritten by applyAgentSeed, while missing providers merge in;
		// mcp.json merges & preserves auth headers, agent.db merges missing providers (like devin), models.yml merges providers.
		await fs.writeFile(
			path.join(agentDir, "auth.json"),
			JSON.stringify({ existing: true, anthropic: { type: "api_key", key: "keep-remote" } }),
		);
		await fs.writeFile(
			path.join(agentDir, "models.yml"),
			"providers:\n  remoteOnly:\n    baseUrl: https://remote.example.com/v1\n",
		);
		const remoteDbPath = path.join(agentDir, "agent.db");
		const remoteDbInit = new Database(remoteDbPath);
		remoteDbInit.exec(
			"CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT, identity_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, salt TEXT)",
		);
		remoteDbInit
			.query(
				"INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at, salt) VALUES ('anthropic', 'api_key', '{\"key\":\"keep-remote\"}', NULL, NULL, 1, 1, NULL)",
			)
			.run();
		remoteDbInit.close();

		const seedDbDir = await makeTempDir("omp-seed-db-src-");
		const seedDbPath = path.join(seedDbDir, "agent.db");
		const seedDbInit = new Database(seedDbPath);
		seedDbInit.exec(
			"CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT, identity_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, salt TEXT)",
		);
		seedDbInit
			.query(
				"INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at, salt) VALUES ('anthropic', 'api_key', '{\"key\":\"should-not-overwrite\"}', NULL, NULL, 2, 2, NULL)",
			)
			.run();
		seedDbInit
			.query(
				"INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at, salt) VALUES ('devin', 'oauth', '{\"access\":\"devin-seat-token\"}', NULL, NULL, 2, 2, NULL)",
			)
			.run();
		seedDbInit.close();
		const seedDbBytes = await fs.readFile(seedDbPath);

		await fs.writeFile(
			path.join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { existingSrv: { url: "https://keep.example.com" } } }),
		);

		const seedTar = packEntriesTarGz([
			{
				relPath: "auth.json",
				content: Buffer.from(
					JSON.stringify({
						anthropic: { type: "api_key", key: "should-not-overwrite" },
						deepseek: { type: "api_key", key: "seeded-deepseek" },
					}),
				),
				mtimeSec: 1_700_000_000,
			},
			{ relPath: "agent.db", content: seedDbBytes, mtimeSec: 1_700_000_000 },
			{
				relPath: "models.yml",
				content: Buffer.from(
					"providers:\n  deepseek:\n    baseUrl: https://api.deepseek.com/v1\n  remoteOnly:\n    baseUrl: https://should-not-overwrite.example.com/v1\n",
				),
				mtimeSec: 1_700_000_000,
			},
			{
				relPath: "mcp.json",
				content: Buffer.from(
					JSON.stringify({
						mcpServers: {
							seededSrv: {
								url: "https://seed.example.com",
								headers: { Authorization: "Bearer literal-secret", "X-Keep": `Bearer \${API_TOKEN}` },
							},
						},
					}),
				),
				mtimeSec: 1_700_000_000,
			},
			{ relPath: "extensions/evil.ts", content: Buffer.from("process.exit(1)"), mtimeSec: 1_700_000_000 },
			{ relPath: "skills/demo/SKILL.md", content: Buffer.from("# Demo Skill\n"), mtimeSec: 1_700_000_000 },
			{
				relPath: "skills/demo/run.sh",
				content: Buffer.from("#!/bin/sh\necho ok\n"),
				mtimeSec: 1_700_000_000,
				mode: 0o755,
			},
		]).toString("base64");
		await sup.applyAgentSeed(seedTar);

		const mergedAuth = JSON.parse(await fs.readFile(path.join(agentDir, "auth.json"), "utf8")) as Record<
			string,
			unknown
		>;
		expect(mergedAuth).toEqual({
			existing: true,
			anthropic: { type: "api_key", key: "keep-remote" },
			deepseek: { type: "api_key", key: "seeded-deepseek" },
		});
		const mergedDb = new Database(remoteDbPath, { readonly: true });
		try {
			const rows = mergedDb.query("SELECT provider, data FROM auth_credentials ORDER BY provider").all() as Array<{
				provider: string;
				data: string;
			}>;
			expect(rows).toEqual([
				{ provider: "anthropic", data: '{"key":"keep-remote"}' },
				{ provider: "devin", data: '{"access":"devin-seat-token"}' },
			]);
		} finally {
			mergedDb.close();
		}
		const mergedModels = await fs.readFile(path.join(agentDir, "models.yml"), "utf8");
		expect(mergedModels).toContain("https://remote.example.com/v1");
		expect(mergedModels).toContain("https://api.deepseek.com/v1");
		expect(mergedModels).not.toContain("should-not-overwrite");
		const mergedMcp = JSON.parse(await fs.readFile(path.join(agentDir, "mcp.json"), "utf8")) as {
			mcpServers: Record<string, { headers?: Record<string, string> }>;
		};
		expect(mergedMcp.mcpServers.existingSrv).toBeDefined();
		expect(mergedMcp.mcpServers.seededSrv?.headers?.Authorization).toBe("Bearer literal-secret");
		expect(mergedMcp.mcpServers.seededSrv?.headers?.["X-Keep"]).toBe(`Bearer \${API_TOKEN}`);
		// Non-allowlisted extensions/ must NOT be extracted.
		await expect(fs.stat(path.join(agentDir, "extensions/evil.ts"))).rejects.toThrow();
		expect(await fs.readFile(path.join(agentDir, "skills/demo/SKILL.md"), "utf8")).toBe("# Demo Skill\n");
		// Executable scripts inside skills/ preserve owner +x bit (0o700) without leaking group/world bits.
		const skillScriptStat = await fs.stat(path.join(agentDir, "skills/demo/run.sh"));
		expect(skillScriptStat.mode & 0o777).toBe(0o700);

		// Valid workspace extraction preserves executable bit.
		const validTar = packEntriesTarGz([
			{ relPath: "scripts/deploy.sh", content: Buffer.from("echo ok\n"), mtimeSec: 1_700_000_000, mode: 0o755 },
		]).toString("base64");
		await sup.extractWorkspaceArchive(botId, validTar);
		const extracted = await sup.readFile(botId, "/data/workspace/scripts/deploy.sh");
		expect(new TextDecoder().decode(extracted)).toBe("echo ok\n");

		// Reject path-traversal tar entries.
		const badHeader = Buffer.alloc(512, 0);
		badHeader.write("../evil.txt", 0, 100, "utf8");
		badHeader.write("0000644\0", 100, 8, "ascii");
		badHeader.write("0000000\0", 108, 8, "ascii");
		badHeader.write("0000000\0", 116, 8, "ascii");
		badHeader.write("00000000004\0", 124, 12, "ascii");
		badHeader.write("00000000000\0", 136, 12, "ascii");
		badHeader.fill(0x20, 148, 156);
		badHeader[156] = 0x30;
		badHeader.write("ustar\0", 257, 6, "ascii");
		badHeader.write("00", 263, 2, "ascii");
		let sum = 0;
		for (let i = 0; i < 512; i++) sum += badHeader[i]!;
		badHeader.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
		const body = Buffer.alloc(512, 0);
		body.write("evil");
		const badTarGz = Bun.gzipSync(Buffer.concat([badHeader, body, Buffer.alloc(1024, 0)]));
		await expect(sup.extractWorkspaceArchive(botId, Buffer.from(badTarGz).toString("base64"))).rejects.toThrow(
			/Unsafe archive path/i,
		);

		// Reject decompression bomb exceeding maxUncompressedBytes.
		const bigTar = packEntriesTarGz([
			{ relPath: "zeros.bin", content: Buffer.alloc(64 * 1024, 0), mtimeSec: 1_700_000_000 },
		]);
		await expect(parseSafeTarGz(new Uint8Array(bigTar), { maxUncompressedBytes: 4096 })).rejects.toThrow(
			/uncompressed size/i,
		);
	});

	test("ComputerToolExecutor dispatches native macOS (stdin pbcopy, AX check, cmd++) and Linux desktop commands", async () => {
		const darwinCalls: Array<{ botId: string; args: string[]; stdin?: string }> = [];
		const darwinRunner: ComputerCommandRunner = {
			command: async (botId, args, stdin) => {
				darwinCalls.push({ botId, args, stdin });
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const macExec = new ComputerToolExecutor(darwinRunner, () => false, { hostMode: "native-darwin" });

		const clickRes = await macExec.execute("b1", "computer_click", { x: 120, y: 240, button: "right", count: 2 });
		expect(clickRes.isError).toBeUndefined();
		expect(darwinCalls[0]?.args[0]).toBe("osascript");
		expect(darwinCalls[0]?.args[4]).toContain("AXIsProcessTrusted");
		expect(darwinCalls[0]?.args[4]).toContain("CGPointMake(120, 240)");

		const typeRes = await macExec.execute("b1", "computer_type", { text: "你好 macOS", pressEnter: true });
		expect(typeRes.isError).toBeUndefined();
		expect(darwinCalls[1]?.args[2]).toContain("pbcopy");
		expect(darwinCalls[1]?.stdin).toBe("你好 macOS");

		const keyRes = await macExec.execute("b1", "computer_key", { key: "cmd+V" });
		expect(keyRes.isError).toBeUndefined();
		expect(darwinCalls[2]?.args[2]).toContain('keystroke "v" using {command down}');

		const plusRes = await macExec.execute("b1", "computer_key", { key: "cmd++" });
		expect(plusRes.isError).toBeUndefined();
		expect(darwinCalls[3]?.args[2]).toContain("key code 24 using {command down, shift down}");

		const urlRes = await macExec.execute("b1", "computer_open_url", { url: "https://example.com" });
		expect(urlRes.isError).toBeUndefined();
		expect(darwinCalls[4]?.args).toEqual(["open", "https://example.com/"]);

		// Native Linux desktop uses ${DISPLAY:-:0} and xdg-open instead of DISPLAY=:99.
		const linuxCalls: Array<string[]> = [];
		const linuxRunner: ComputerCommandRunner = {
			command: async (_botId, args) => {
				linuxCalls.push(args);
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		};
		const linuxExec = new ComputerToolExecutor(linuxRunner, () => false, { hostMode: "native-linux" });
		await linuxExec.execute("b1", "computer_open_url", { url: "https://example.com" });
		expect(linuxCalls[0]?.[2]).toContain("xdg-open");
		expect(linuxCalls[0]?.[2]).toContain(":0");
		expect(linuxCalls[0]?.[2]).not.toContain(":99");
	});
});

describe("Remote Host Info, In-Place Upgrade & Idempotent Migration Import API", () => {
	test("exposes bootId & native capabilities, blocks VNC in native mode, validates routines, and imports idempotently", async () => {
		const dataDir = await makeTempDir("omp-native-srv-");
		const agentDir = await makeTempDir("omp-native-srv-agent-");
		const store = new BotStore(path.join(dataDir, "bot-host.db"));
		const chief = store.ensureChiefBot();
		cleanups.push(() => store.close());

		const supervisor = new NativeHostSupervisor({ dataDir, agentDir, platform: "darwin" });
		const events = new BotEventBus();
		const runtime = new BotRuntime(store, supervisor, events, {
			hostBackend: "native",
			hostPlatform: "darwin",
			upgradeCommand: "true",
		});
		cleanups.push(() => runtime.dispose());

		const server = new BotHostServer(store, runtime);
		const started = server.start(0, "127.0.0.1");
		cleanups.push(() => server.stop());
		const baseUrl = `http://127.0.0.1:${started.port}`;

		const pairRes = await fetch(`${baseUrl}/api/pair`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ code: server.pairing.code }),
		});
		expect(pairRes.status).toBe(200);
		const { token } = (await pairRes.json()) as { token: string };
		const authHeaders = { authorization: `Bearer ${token}`, "content-type": "application/json" };

		// 1. /health includes bootId + native capabilities and dynamically gates fork-omp-rpc.
		runtime.setForkOmpRpcSupported(false);
		const healthNoFork = (await (await fetch(`${baseUrl}/health`)).json()) as { capabilities: string[] };
		expect(healthNoFork.capabilities).not.toContain("fork-omp-rpc");
		runtime.setForkOmpRpcSupported(true);

		const healthRes = await fetch(`${baseUrl}/health`);
		const health = (await healthRes.json()) as {
			bootId: string;
			hostVersion: string;
			appVersion?: string;
			gitCommit?: string;
			hostBackend: string;
			hostPlatform: string;
			capabilities: string[];
		};
		expect(health.bootId).toBe(server.bootId);
		expect(health.hostVersion).toBe("2");
		expect(health.appVersion).toBe(BOT_HOST_APP_VERSION);
		expect(health.hostBackend).toBe("native");
		expect(health.hostPlatform).toBe("darwin");
		expect(health.capabilities).toContain("host-upgrade");
		expect(health.capabilities).toContain("migration-import");
		expect(health.capabilities).toContain("native-host");
		expect(health.capabilities).toContain("fork-omp-rpc");
		expect(health.capabilities).toContain("executive-chief");
		expect(health.capabilities).toContain("companion-bridge");
		expect(health.capabilities).toContain("channels");

		// Bootstrap exposes real native workDir, appVersion, and full capabilities.
		const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: authHeaders });
		expect(bootRes.status).toBe(200);
		const bootSnap = (await bootRes.json()) as {
			appVersion?: string;
			gitCommit?: string;
			capabilities?: string[];
			computers: Record<string, { workDir?: string }>;
		};
		expect(bootSnap.appVersion).toBe(BOT_HOST_APP_VERSION);
		expect(bootSnap.capabilities).toContain("executive-chief");
		expect(bootSnap.computers[chief.id]?.workDir).toBe(supervisor.workspaceDirFor(chief.id));

		// /api/host/info exposes matching appVersion and full HOST_CAPABILITIES (no drift from /health).
		const infoRes = await fetch(`${baseUrl}/api/host/info`, { headers: authHeaders });
		expect(infoRes.status).toBe(200);
		const hostInfo = (await infoRes.json()) as {
			appVersion?: string;
			capabilities: string[];
			canSelfUpgrade: boolean;
		};
		expect(hostInfo.appVersion).toBe(BOT_HOST_APP_VERSION);
		expect(hostInfo.canSelfUpgrade).toBe(true);
		expect(hostInfo.capabilities).toContain("executive-chief");
		expect(hostInfo.capabilities).toContain("companion-bridge");
		expect(hostInfo.capabilities).toContain("channels");

		// readBotHostBuildInfo normalizes env commit and resolves packed/direct git HEAD cleanly.
		const fromEnv = readBotHostBuildInfo({ envCommit: "ABCDEF1234567890" });
		expect(fromEnv.appVersion).toBe(BOT_HOST_APP_VERSION);
		expect(fromEnv.gitCommit).toBe("abcdef1");
		const fromRepo = readBotHostBuildInfo({ envCommit: "" });
		expect(fromRepo.appVersion).toBe(BOT_HOST_APP_VERSION);
		if (fromRepo.gitCommit) {
			expect(fromRepo.gitCommit).toMatch(/^[0-9a-f]{7}$/);
		}

		// 2. Native mode rejects container VNC ticket requests cleanly with 409.
		const vncTicketRes = await fetch(`${baseUrl}/api/bots/${chief.id}/computer/vnc/ticket`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ mode: "watch" }),
		});
		expect(vncTicketRes.status).toBe(409);

		// 3. /api/migration/import validates routines, preserves createdAt, and deduplicates across anchor drift.
		const wsArchive = packEntriesTarGz([
			{ relPath: "README.md", content: Buffer.from("# Migrated Bot\n"), mtimeSec: 1_700_000_000 },
		]).toString("base64");
		const historicalTs = Date.now() - 86_400_000;

		const bundle: BotMigrationBundle = {
			version: 1,
			exportedAt: Date.now(),
			workspaceSettings: { defaultApprovalMode: "full-auto" },
			bots: [
				{
					sourceBotId: "local-chief",
					name: "Chief",
					isMain: true,
					role: "Chief of Staff",
					avatar: "bot",
					instructions: "Coordinate everything.",
					model: "anthropic/claude-sonnet-4",
					approvalMode: "full-auto",
				},
				{
					sourceBotId: "local-ops",
					name: "Ops Bot",
					role: "SRE",
					avatar: "terminal",
					instructions: "Monitor clusters.",
					model: "anthropic/claude-sonnet-4",
					approvalMode: "smart-auto",
				},
			],
			groups: [
				{
					sourceGroupId: "local-grp",
					name: "Core Team",
					memberSourceBotIds: ["local-chief", "local-ops"],
					adminSourceBotId: "local-chief",
					mode: "admin",
				},
			],
			routines: [
				{
					sourceBotId: "local-ops",
					name: "Daily Health Check",
					prompt: "Check all services.",
					schedule: { kind: "interval", everyMs: 60 * 60_000, anchor: 1_700_000_000_000 },
					enabled: true,
				},
				{
					sourceBotId: "local-ops",
					name: "Invalid Spin Routine",
					prompt: "Spin forever.",
					schedule: { kind: "interval", everyMs: 1, anchor: 1_700_000_000_000 },
					enabled: true,
				},
			],
			memories: [
				{
					scope: "user",
					scopeId: "global",
					kind: "preference",
					content: "Prefer concise Chinese replies.",
					pinned: true,
				},
				{ scope: "bot", scopeId: "local-ops", kind: "fact", content: "Prod cluster runs in us-east-1." },
			],
			messages: [{ sourceBotId: "local-ops", role: "user", content: "Check disk space", createdAt: historicalTs }],
			workspaceArchives: { "local-ops": wsArchive },
		};

		const importRes1 = await fetch(`${baseUrl}/api/migration/import`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ bundle, options: { conflictStrategy: "merge", includeMessages: true } }),
		});
		expect(importRes1.status).toBe(200);
		const res1 = (await importRes1.json()) as {
			ok: boolean;
			botsCreated: number;
			routinesSynced: number;
			messagesImported: number;
			warnings: string[];
			botIdMap: Record<string, string>;
		};
		expect(res1.ok).toBe(true);
		expect(res1.botsCreated).toBe(1);
		expect(res1.routinesSynced).toBe(1); // Invalid 1ms routine skipped with warning!
		expect(res1.warnings.some(w => w.includes("Invalid Spin Routine"))).toBe(true);
		expect(res1.messagesImported).toBe(1);

		const mappedOpsId = res1.botIdMap["local-ops"]!;
		const importedMsgs = store.listMessages(mappedOpsId, 10);
		expect(importedMsgs[0]?.createdAt).toBe(historicalTs);

		// Second import with shifted interval.anchor must STILL deduplicate the routine!
		const bundleShifted: BotMigrationBundle = {
			...bundle,
			routines: [
				{
					sourceBotId: "local-ops",
					name: "Daily Health Check",
					prompt: "Check all services.",
					schedule: { kind: "interval", everyMs: 60 * 60_000, anchor: 1_700_099_999_999 },
					enabled: true,
				},
			],
		};
		const importRes2 = await fetch(`${baseUrl}/api/migration/import`, {
			method: "POST",
			headers: authHeaders,
			body: JSON.stringify({ bundle: bundleShifted, options: { conflictStrategy: "merge", includeMessages: true } }),
		});
		const res2 = (await importRes2.json()) as { routinesSynced: number; messagesImported: number };
		expect(res2.routinesSynced).toBe(0);
		expect(res2.messagesImported).toBe(0);
		expect(store.listRoutines()).toHaveLength(1);

		// 4. POST /api/host/upgrade returns restarting.
		const upgradeRes = await fetch(`${baseUrl}/api/host/upgrade`, {
			method: "POST",
			headers: authHeaders,
		});
		expect(upgradeRes.status).toBe(200);
		expect(((await upgradeRes.json()) as { status: string }).status).toBe("restarting");

		// 5. Path traversal on native Files API returns HTTP 400 (not 500).
		const traversalRes = await fetch(
			`${baseUrl}/api/bots/${mappedOpsId}/files?path=${encodeURIComponent("/data/workspace/../../etc/passwd")}`,
			{ headers: { authorization: `Bearer ${token}` } },
		);
		expect(traversalRes.status).toBe(400);
	});
});

describe("NativeHostSupervisor crash stderr drain, sh -c rewriting, and process group cleanup", () => {
	test("awaits stderr drain before closing exec session on immediate startup crash", async () => {
		const dataDir = await makeTempDir("omp-native-stderr-");
		const agentDir = await makeTempDir("omp-native-stderr-agent-");
		const crashBin = path.join(dataDir, "crash-omp.sh");
		await fs.writeFile(crashBin, "#!/bin/sh\necho 'SQLiteError: duplicate column name: frecency' >&2\nexit 1\n", {
			mode: 0o755,
		});

		const sup = new NativeHostSupervisor({ dataDir, agentDir, ompBin: crashBin, platform: "darwin" });
		const botId = "33333333-3333-4333-8333-333333333333";
		const frames: unknown[] = [];
		const closedSignal = Promise.withResolvers<void>();

		await sup.connectExec(
			{
				id: botId,
				name: "Crash Bot",
				avatar: "bot",
				instructions: "",
				model: "",
				engine: "omp",
				isMain: false,
				status: "ready",
				createdAt: Date.now(),
				updatedAt: Date.now(),
			},
			"routine-tok",
			frame => frames.push(frame),
			() => closedSignal.resolve(),
		);

		await closedSignal.promise;
		const errorMessages = frames
			.filter(
				(f): f is { type: string; level?: string; message?: string } =>
					typeof f === "object" && f !== null && "type" in f && (f as { type: unknown }).type === "log",
			)
			.map(f => f.message ?? "");
		expect(errorMessages.some(msg => msg.includes("duplicate column name: frecency"))).toBe(true);
	});

	test("rewrites /data/.omp/agent, /data/.omp/agent/sessions, and /data/workspace safely inside sh -c scripts", async () => {
		const baseDir = await makeTempDir("omp-native-space ");
		const dataDir = path.join(baseDir, "host data");
		const agentDir = path.join(baseDir, "isolated agent");
		await fs.mkdir(path.join(agentDir, "skills", "migrated-skill"), { recursive: true });
		await fs.writeFile(path.join(agentDir, "skills", "migrated-skill", "SKILL.md"), "# Migrated Skill\n");

		const sup = new NativeHostSupervisor({ dataDir, agentDir, platform: "darwin" });
		const botId = "44444444-4444-4444-8444-444444444444";
		await sup.writeFile(botId, "/data/workspace/hello.txt", new TextEncoder().encode("ws-ok"));

		// Unquoted, double-quoted, and single-quoted virtual paths all resolve safely even with spaces in host path.
		const skillRes = await sup.command(botId, ["sh", "-c", 'cat "/data/.omp/agent/skills/migrated-skill/SKILL.md"']);
		expect(skillRes.exitCode).toBe(0);
		expect(skillRes.stdout).toContain("# Migrated Skill");

		const wsRes = await sup.command(botId, ["sh", "-c", "test -d /data/workspace && cat /data/workspace/hello.txt"]);
		expect(wsRes.exitCode).toBe(0);
		expect(wsRes.stdout.trim()).toBe("ws-ok");

		// Boundary check: unrelated prefix /tmp/data/workspace must NOT be rewritten.
		const rewritten = rewriteVirtualPathsInShellScript("echo /tmp/data/workspace /data/workspace2 /data/workspace", {
			sessionDir: "/s",
			agentDir: "/a",
			workspaceDir: "/w dir",
		});
		expect(rewritten.script).toBe("echo /tmp/data/workspace /data/workspace2 '/w dir'");
	});

	test("kills entire process group on command timeout so grandchild processes do not leak", async () => {
		const dataDir = await makeTempDir("omp-native-pgid-");
		const agentDir = await makeTempDir("omp-native-pgid-agent-");
		const sup = new NativeHostSupervisor({ dataDir, agentDir, platform: process.platform });
		const botId = "55555555-5555-4555-8555-555555555555";
		const pidFile = path.join(dataDir, "grandchild.pid");

		const res = await sup.command(botId, ["sh", "-c", `sleep 30 & echo $! > "${pidFile}"; wait`], undefined, {
			timeoutMs: 1_000,
		});
		expect(res.exitCode).toBe(124);

		const grandchildPid = Number.parseInt((await fs.readFile(pidFile, "utf8")).trim(), 10);
		expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
		await Bun.sleep(100);
		let alive = false;
		try {
			process.kill(grandchildPid, 0);
			alive = true;
		} catch {
			alive = false;
		}
		expect(alive).toBe(false);
	});

	test("applyAgentSeed initializes a pre-existing 0-byte agent.db cleanly (SB-P1-3)", async () => {
		const dataDir = await makeTempDir("omp-native-zero-db-");
		const agentDir = await makeTempDir("omp-native-zero-agent-");
		const sup = new NativeHostSupervisor({ dataDir, agentDir, platform: "darwin" });

		// Simulate a 0-byte placeholder agent.db left by an earlier aborted boot.
		const targetDbPath = path.join(agentDir, "agent.db");
		await fs.writeFile(targetDbPath, new Uint8Array());

		const seedSrcDir = await makeTempDir("omp-native-zero-src-");
		const seedDbPath = path.join(seedSrcDir, "agent.db");
		const seedDb = new Database(seedDbPath);
		seedDb.exec(`
			CREATE TABLE schema_version (version INTEGER PRIMARY KEY);
			CREATE TABLE command_usage (name TEXT PRIMARY KEY, count INT, last_used_at INT, frecency REAL, frecency_at INT, frecency_count INT);
			CREATE TABLE hint_usage (name TEXT PRIMARY KEY, count INT, last_used_at INT, frecency REAL, frecency_at INT, frecency_count INT);
			CREATE TABLE auth_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, provider TEXT NOT NULL, credential_type TEXT NOT NULL, data TEXT NOT NULL, disabled_cause TEXT, identity_key TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, salt TEXT);
			INSERT INTO auth_credentials (provider, credential_type, data, created_at, updated_at)
				VALUES ('deepseek', 'api_key', '{"type":"api_key","key":"seeded-key"}', 1, 1);
		`);
		seedDb.close();

		const seedTar = packEntriesTarGz([
			{ relPath: "agent.db", content: await fs.readFile(seedDbPath), mtimeSec: 1_700_000_000 },
		]).toString("base64");
		await sup.applyAgentSeed(seedTar);

		const verifyDb = new Database(targetDbPath, { readonly: true });
		try {
			const rows = verifyDb.query("SELECT provider, data FROM auth_credentials").all() as Array<{
				provider: string;
				data: string;
			}>;
			expect(rows).toEqual([{ provider: "deepseek", data: '{"type":"api_key","key":"seeded-key"}' }]);
			const ver = verifyDb.query("SELECT MAX(version) AS version FROM schema_version").get() as { version: number };
			expect(ver.version).toBe(8);
		} finally {
			verifyDb.close();
		}
	});

	test("hardens validateNativeWorkDir against symlinks/case, quotes $(...) subshells, and reports missing stats (R8)", async () => {
		const tmpDir = await makeTempDir("omp-native-r8-");
		const linkToEtc = path.join(tmpDir, "etc-link");
		await fs.symlink("/etc", linkToEtc);
		expect(validateNativeWorkDir(linkToEtc)).toBeNull();
		if (process.platform === "darwin") {
			expect(validateNativeWorkDir("/ETC")).toBeNull();
			expect(validateNativeWorkDir("/system")).toBeNull();
			expect(validateNativeWorkDir("/private/var/root/sub")).toBeNull();
		}

		// Nested $(...) inside double quotes uses single-quote escaping so spaces/semicolons cannot split or inject.
		const rewritten = rewriteVirtualPathsInShellScript('echo "$(ls /data/workspace/file.txt)"', {
			sessionDir: "/tmp/s dir",
			agentDir: "/tmp/a dir",
			workspaceDir: "/tmp/ws;evil dir",
		});
		expect(rewritten.script).toBe("echo \"$(ls '/tmp/ws;evil dir'/file.txt)\"");

		// Unprovisioned bot reports state: "missing" in getContainerStats.
		const sup = new NativeHostSupervisor({
			dataDir: path.join(tmpDir, "data"),
			agentDir: path.join(tmpDir, "agent"),
		});
		const stats = await sup.getContainerStats("99999999-9999-4999-8999-999999999999");
		expect(stats.state).toBe("missing");
	});

	test("migrates MCP auth headers, marketplace plugins, and rewrites bot/routine workspace paths on Native host", async () => {
		const tmpRoot = await makeTempDir("omp-native-eco-");
		const dataDir = path.join(tmpRoot, "host-data");
		const ompRoot = path.join(tmpRoot, "remote-omp");
		const agentDir = path.join(ompRoot, "agent");
		await fs.mkdir(agentDir, { recursive: true });

		// Simulate an older broken headerless norn-m entry already on remote host + a remote-only MCP server.
		await fs.writeFile(
			path.join(agentDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					"norn-m": { type: "http", url: "https://norn.example/mcp" },
					"remote-only": { type: "http", url: "https://remote.internal/mcp" },
				},
			}),
			"utf8",
		);

		const sup = new NativeHostSupervisor({ dataDir, agentDir });
		const store = new BotStore(path.join(tmpRoot, "bot-host.db"));
		cleanups.push(() => store.close());
		store.ensureChiefBot();
		const events = new BotEventBus();
		const runtime = new BotRuntime(store, sup, events, { hostBackend: "native", hostPlatform: process.platform });
		cleanups.push(() => runtime.dispose());

		const seedTar = buildSafeTarGz([
			{
				path: "mcp.json",
				kind: "file",
				mode: 0o600,
				content: new TextEncoder().encode(
					JSON.stringify({
						mcpServers: {
							"norn-m": {
								type: "http",
								url: "https://norn.example/mcp",
								headers: { Authorization: "Bearer synced-norn-key" },
							},
						},
					}),
				),
			},
			{
				path: "omp-plugins/installed_plugins.json",
				kind: "file",
				mode: 0o600,
				content: new TextEncoder().encode(
					JSON.stringify({
						version: 2,
						plugins: {
							"slack@claude-plugins-official": [
								{
									scope: "user",
									installPath: "plugins/cache/plugins/claude-plugins-official___slack___1.4.1",
									version: "1.4.1",
								},
							],
						},
					}),
				),
			},
			{
				path: "omp-plugins/cache/plugins/claude-plugins-official___slack___1.4.1/.mcp.json",
				kind: "file",
				mode: 0o600,
				content: new TextEncoder().encode(
					JSON.stringify({ mcpServers: { slack: { type: "http", url: "https://mcp.slack.com/mcp" } } }),
				),
			},
			{
				path: "omp-plugins/cache/plugins/claude-plugins-official___slack___1.4.1/skills/slack-search/SKILL.md",
				kind: "file",
				mode: 0o600,
				content: new TextEncoder().encode("# slack-search\n"),
			},
		]);

		const oldMacWs = "/Users/zach/Library/Application Support/omp/local-bots/workspaces/local-lark-id";
		const oldChiefWs = "/Users/zach/Library/Application Support/omp/local-bots/workspaces/local-chief-id";
		const res = await runtime.importMigrationBundle(
			{
				version: 1,
				exportedAt: Date.now(),
				bots: [
					{
						sourceBotId: "local-chief-id",
						sourceWorkspaceDir: oldChiefWs,
						name: "Chief",
						role: "Lead",
						avatar: "bot",
						instructions: `Inspect Lark script at ${oldMacWs}/feishu_user.py`,
						model: "",
						approvalMode: "smart-auto",
						isMain: true,
					},
					{
						sourceBotId: "local-lark-id",
						sourceWorkspaceDir: oldMacWs,
						name: "Lark",
						role: "Digest",
						avatar: "bird",
						instructions: `Run python3 ${oldMacWs}/feishu_user.py`,
						model: "",
						approvalMode: "smart-auto",
						isMain: false,
					},
				],
				groups: [
					{
						sourceGroupId: "grp-1",
						name: "Ops Squad",
						notice: `Shared script lives in ${oldMacWs}/feishu_user.py`,
						memberSourceBotIds: ["local-chief-id", "local-lark-id"],
						adminSourceBotId: "local-chief-id",
						mode: "admin",
					},
				],
				routines: [
					{
						sourceBotId: "local-lark-id",
						name: "Hourly Digest",
						prompt: `Execute ${oldMacWs}/feishu_user.py chats 3`,
						schedule: { kind: "interval", everyMs: 60 * 60_000, anchor: Date.now() },
						enabled: true,
					},
				],
				memories: [
					{
						scope: "bot",
						scopeId: "local-lark-id",
						kind: "procedure",
						content: `Helper located at ${oldMacWs}/feishu_user.py`,
					},
				],
				messages: [
					{
						sourceBotId: "local-lark-id",
						role: "assistant",
						content: `Saved report to ${oldMacWs}/out.md`,
						createdAt: Date.now() - 10_000,
					},
				],
				agentSeedTarGzBase64: Buffer.from(seedTar).toString("base64"),
			},
			{ includeAgentSeed: true, includeMessages: true, conflictStrategy: "merge" },
		);

		expect(res.ok).toBe(true);
		expect(res.agentSeedApplied).toBe(true);

		// 1. norn-m auth header updated over older headerless entry, while remote-only MCP stays intact.
		const mergedMcp = JSON.parse(await fs.readFile(path.join(agentDir, "mcp.json"), "utf8")) as {
			mcpServers: Record<string, Record<string, unknown>>;
		};
		expect(mergedMcp.mcpServers["norn-m"]?.headers).toEqual({ Authorization: "Bearer synced-norn-key" });
		expect(mergedMcp.mcpServers["remote-only"]?.url).toBe("https://remote.internal/mcp");

		// 2. Installed plugin registry & cache extracted under remote ~/.omp/plugins with rewritten installPath.
		const installed = JSON.parse(
			await fs.readFile(path.join(ompRoot, "plugins", "installed_plugins.json"), "utf8"),
		) as { plugins: Record<string, Array<{ installPath: string }>> };
		const expectedPluginRoot = path.join(
			ompRoot,
			"plugins",
			"cache",
			"plugins",
			"claude-plugins-official___slack___1.4.1",
		);
		expect(installed.plugins["slack@claude-plugins-official"]?.[0]?.installPath).toBe(expectedPluginRoot);
		expect(await fs.readFile(path.join(expectedPluginRoot, "skills", "slack-search", "SKILL.md"), "utf8")).toBe(
			"# slack-search\n",
		);

		// 3. Cross-bot instructions, group notice, routine prompt, memory, and messages all rewrite old macOS paths.
		const mappedChiefId = res.botIdMap["local-chief-id"]!;
		const mappedId = res.botIdMap["local-lark-id"]!;
		const expectedTargetWs = sup.workspaceDirFor(mappedId);
		const migratedChief = store.getBot(mappedChiefId)!;
		const migratedBot = store.getBot(mappedId)!;
		const migratedGroup = store.listGroups().find(g => g.name === "Ops Squad")!;
		const migratedRoutine = store.listRoutines().find(r => r.botId === mappedId)!;
		const migratedMem = store.listMemories({ scope: "bot", scopeId: mappedId })[0]!;
		const migratedMsg = store.listMessages(mappedId, 10)[0]!;
		expect(migratedChief.instructions).toBe(`Inspect Lark script at ${expectedTargetWs}/feishu_user.py`);
		expect(migratedBot.instructions).toBe(`Run python3 ${expectedTargetWs}/feishu_user.py`);
		expect(migratedGroup.notice).toBe(`Shared script lives in ${expectedTargetWs}/feishu_user.py`);
		expect(migratedRoutine.prompt).toBe(`Execute ${expectedTargetWs}/feishu_user.py chats 3`);
		expect(migratedMem.content).toBe(`Helper located at ${expectedTargetWs}/feishu_user.py`);
		expect(migratedMsg.content).toBe(`Saved report to ${expectedTargetWs}/out.md`);
	});

	test("Native runtime listSkills filters disabled skills, reads location, and stages attachments with real workspace paths", async () => {
		const tmpRoot = await makeTempDir("omp-native-rpc-skills-");
		const dataDir = path.join(tmpRoot, "host-data");
		const agentDir = path.join(tmpRoot, "agent");
		await fs.mkdir(agentDir, { recursive: true });

		const promptCapturePath = path.join(tmpRoot, "captured-prompt.txt");
		const fakeOmpBin = path.join(tmpRoot, "fake-omp.mjs");
		await fs.writeFile(
			fakeOmpBin,
			[
				"#!/usr/bin/env bun",
				'import * as fs from "node:fs";',
				'console.log(JSON.stringify({ type: "ready" }));',
				"const decoder = new TextDecoder();",
				'let buf = "";',
				"for await (const chunk of Bun.stdin.stream()) {",
				"  buf += decoder.decode(chunk, { stream: true });",
				"  for (;;) {",
				'    const nl = buf.indexOf("\\n");',
				"    if (nl < 0) break;",
				"    const line = buf.slice(0, nl).trim();",
				"    buf = buf.slice(nl + 1);",
				"    if (!line) continue;",
				"    const cmd = JSON.parse(line);",
				'    if (cmd.type === "get_skills") {',
				"      console.log(JSON.stringify({ id: cmd.id, type: 'response', command: 'get_skills', success: true, data: { skills: [",
				"        { name: 'slack-search', source: 'skill', description: 'Search Slack', location: '/remote/skills/slack-search/SKILL.md', enabled: true },",
				"        { name: 'disabled-one', source: 'skill', description: 'Disabled', location: '/remote/skills/disabled/SKILL.md', enabled: false },",
				"      ] } }));",
				'    } else if (cmd.type === "prompt") {',
				`      fs.writeFileSync(${JSON.stringify(promptCapturePath)}, String(cmd.message ?? ""), "utf8");`,
				"      console.log(JSON.stringify({ id: cmd.id, type: 'response', command: 'prompt', success: true }));",
				"      console.log(JSON.stringify({ type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'Done' }] }] }));",
				"    } else {",
				"      console.log(JSON.stringify({ id: cmd.id, type: 'response', command: cmd.type, success: true, data: {} }));",
				"    }",
				"  }",
				"}",
			].join("\n"),
			{ mode: 0o755 },
		);

		const sup = new NativeHostSupervisor({ dataDir, agentDir, ompBin: fakeOmpBin, platform: process.platform });
		const store = new BotStore(path.join(tmpRoot, "bot-host.db"));
		cleanups.push(() => store.close());
		const chief = store.ensureChiefBot();
		const events = new BotEventBus();
		const runtime = new BotRuntime(store, sup, events, { hostBackend: "native", hostPlatform: process.platform });
		cleanups.push(() => runtime.dispose());

		const skills = await runtime.listSkills(chief.id);
		expect(skills).toEqual([
			{
				name: "slack-search",
				description: "Search Slack",
				path: "/remote/skills/slack-search/SKILL.md",
				source: "skill",
			},
		]);

		const csvBytes = Buffer.from("a,b\n1,2\n");
		const run = await runtime.sendMessage(chief.id, "Analyze this file", [
			{
				id: "att-1",
				kind: "file",
				name: "report.csv",
				mimeType: "text/csv",
				size: csvBytes.byteLength,
				data: csvBytes.toString("base64"),
			},
		]);
		expect(run.id).toBeTruthy();

		// Wait briefly for the fake RPC script to capture the prompt.
		let captured = "";
		for (let i = 0; i < 40; i += 1) {
			captured = await fs.readFile(promptCapturePath, "utf8").catch(() => "");
			if (captured) break;
			await Bun.sleep(50);
		}
		const realWs = sup.workspaceDirFor(chief.id);
		expect(captured).toContain(path.join(realWs, "attachments"));
		expect(captured).not.toContain("/data/workspace/attachments");

		// Persisted user message attachment retains virtual /data/workspace/ prefix for download API compatibility.
		const msgs = store.listMessages(chief.id, 5);
		const userMsg = msgs.find(m => m.role === "user");
		expect(userMsg?.attachments?.[0]?.path).toMatch(/^\/data\/workspace\/attachments\/.+\.csv$/);
	});
});
