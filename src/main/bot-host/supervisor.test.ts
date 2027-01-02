import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import type { Subprocess } from "bun";
import type { BotProfile } from "./protocol";
import { buildSafeTarGz, parseSafeTarGz } from "./safe-tar";
import {
	buildContainerProxyEnvArgs,
	buildContainerRunArgs,
	ensureContainerImage,
	provisionBotGatewayAuth,
	resolveBotDnsArgs,
	resolveContainerProxyEnvMap,
	type SupervisorDependencies,
	sanitizeSeedMcpJson,
	startSupervisor,
	validateContainerFilePath,
} from "./supervisor";
import { BOT_EVENT_FILTER_TYPES, SupervisorClient } from "./supervisor-client";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

function buildTarGzBase64(files: Array<{ name: string; content: Uint8Array | string }>): string {
	const blocks: Uint8Array[] = [];
	const enc = new TextEncoder();
	for (const file of files) {
		const data = typeof file.content === "string" ? enc.encode(file.content) : file.content;
		const header = new Uint8Array(512);
		const nameBytes = enc.encode(file.name);
		header.set(nameBytes.subarray(0, 100), 0);
		header.set(enc.encode("0000600\0"), 100);
		header.set(enc.encode("0000000\0"), 108);
		header.set(enc.encode("0000000\0"), 116);
		header.set(enc.encode(`${data.byteLength.toString(8).padStart(11, "0")}\0`), 124);
		header.set(
			enc.encode(
				`${Math.floor(Date.now() / 1000)
					.toString(8)
					.padStart(11, "0")}\0`,
			),
			136,
		);
		for (let i = 148; i < 156; i++) header[i] = 0x20;
		header[156] = 0x30; // regular file
		header.set(enc.encode("ustar\0"), 257);
		header.set(enc.encode("00"), 263);
		let sum = 0;
		for (let i = 0; i < 512; i++) sum += header[i]!;
		header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
		blocks.push(header);
		blocks.push(data);
		const pad = (512 - (data.byteLength % 512)) % 512;
		if (pad > 0) blocks.push(new Uint8Array(pad));
	}
	blocks.push(new Uint8Array(1024));
	const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
	const tar = new Uint8Array(total);
	let offset = 0;
	for (const b of blocks) {
		tar.set(b, offset);
		offset += b.byteLength;
	}
	const gz = Bun.gzipSync(tar);
	return Buffer.from(gz).toString("base64");
}

function createAgentDbBytes(options: {
	schemaVersion?: number;
	withFrecencyCols?: boolean;
	rows: Array<{
		provider: string;
		credentialType: string;
		data: string;
		identityKey?: string | null;
		updatedAt?: number;
	}>;
}): Uint8Array {
	const db = new Database(":memory:");
	try {
		db.exec(`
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
		if (options.withFrecencyCols) {
			db.exec(`
				CREATE TABLE command_usage (name TEXT PRIMARY KEY, frecency REAL, frecency_at INTEGER, frecency_count INTEGER);
				CREATE TABLE hint_usage (name TEXT PRIMARY KEY, frecency REAL, frecency_at INTEGER, frecency_count INTEGER);
			`);
		}
		if (options.schemaVersion !== undefined) {
			db.query("INSERT INTO schema_version(version) VALUES (?)").run(options.schemaVersion);
		}
		const ins = db.query(
			"INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause, identity_key, created_at, updated_at, salt) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL)",
		);
		for (const row of options.rows) {
			const ts = row.updatedAt ?? 1_700_000_000;
			ins.run(row.provider, row.credentialType, row.data, row.identityKey ?? null, ts, ts);
		}
		return db.serialize();
	} finally {
		db.close();
	}
}

function makeBot(id: string): BotProfile {
	return {
		id,
		name: "Test Bot",
		role: "Worker",
		avatar: "🤖",
		instructions: "",
		model: "",
		engine: "omp",
		status: "ready",
		createdAt: Date.now(),
		updatedAt: Date.now(),
	};
}

function startTestSupervisor(deps: SupervisorDependencies): {
	baseUrl: string;
	token: string;
	client: SupervisorClient;
} {
	const token = "t".repeat(43);
	const server = startSupervisor(0, { token, ...deps });
	cleanups.push(() => server.stop(true));
	const baseUrl = `http://127.0.0.1:${server.port}`;
	return { baseUrl, token, client: new SupervisorClient(baseUrl, token) };
}

describe("Supervisor HTTP/WS integration", () => {
	test("validateExecContainer rejects stopped and error containers with HTTP 409", async () => {
		const botId = "11111111-1111-4111-8111-111111111111";
		const { baseUrl, token } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "stopped" }),
		});

		const execRes = await fetch(`${baseUrl}/exec?container=${encodeURIComponent(`omp-bot-${botId}`)}`, {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(execRes.status).toBe(409);

		const cmdRes = await fetch(`${baseUrl}/containers/${botId}/command`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ args: ["true"] }),
		});
		expect(cmdRes.status).toBe(409);

		const { baseUrl: errUrl, token: errTok } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "error" }),
		});
		const fileRes = await fetch(`${errUrl}/containers/${botId}/file?path=%2Fdata%2Fworkspace%2Fa.txt`, {
			headers: { authorization: `Bearer ${errTok}` },
		});
		expect(fileRes.status).toBe(409);
	});

	test("forwards pre-negotiation stderr crash logs before closing exec WebSocket (B-P0-3)", async () => {
		const botId = "22222222-2222-4222-8222-222222222222";
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			spawnExec: () =>
				Bun.spawn(
					[
						process.execPath,
						"-e",
						'console.error("Fatal boot error: duplicate column name: frecency"); process.exit(1);',
					],
					{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
				),
		});

		const frames: unknown[] = [];
		const closed = Promise.withResolvers<void>();
		await client.connectExec(
			makeBot(botId),
			"r".repeat(43),
			frame => {
				frames.push(frame);
			},
			() => {
				closed.resolve();
			},
		);
		await closed.promise;

		const errorLogs = frames
			.filter(
				(f): f is { type: string; level: string; message: string } =>
					typeof f === "object" && f !== null && "type" in f && (f as { type: unknown }).type === "log",
			)
			.map(f => f.message);
		expect(errorLogs.some(msg => msg.includes("Fatal boot error: duplicate column name: frecency"))).toBe(true);
		expect(errorLogs.some(msg => msg.includes("Bot process exited (1)."))).toBe(true);
	});

	test("handles startExec failure cleanly by sending an error log frame and closing WS", async () => {
		const botId = "33333333-3333-4333-8333-333333333333";
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async () => {
				throw new Error("docker daemon unreachable");
			},
			spawnExec: () => {
				throw new Error("should not spawn after runDocker failure");
			},
		});

		const frames: unknown[] = [];
		const closed = Promise.withResolvers<void>();
		await client.connectExec(
			makeBot(botId),
			"r".repeat(43),
			frame => frames.push(frame),
			() => closed.resolve(),
		);
		await closed.promise;

		const logMessages = frames
			.filter(
				(f): f is { type: string; level: string; message: string } =>
					typeof f === "object" && f !== null && "type" in f && (f as { type: unknown }).type === "log",
			)
			.map(f => f.message);
		expect(logMessages.some(msg => msg.includes("docker daemon unreachable"))).toBe(true);
	});

	test("passes real command timeout to docker wrapper and reports accurate duration (B-P1-2)", async () => {
		const botId = "44444444-4444-4444-8444-444444444444";
		const calls: Array<{ args: string[]; timeoutMs?: number }> = [];
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async (args, _stdin, timeoutMs) => {
				calls.push({ args, timeoutMs });
				return { stdout: "", stderr: "", exitCode: 124 };
			},
		});

		const defaultRes = await client.command(botId, ["sleep", "200"]);
		expect(defaultRes.exitCode).toBe(124);
		expect(defaultRes.stderr).toContain("[timed out after 120s]");
		expect(calls[0]?.args).toEqual(["exec", `omp-bot-${botId}`, "timeout", "-k", "5", "120", "sleep", "200"]);
		expect(calls[0]?.timeoutMs).toBe(125_000);

		const customRes = await client.command(botId, ["sleep", "30"], undefined, { timeoutMs: 15_000 });
		expect(customRes.exitCode).toBe(124);
		expect(customRes.stderr).toContain("[timed out after 15s]");
		expect(calls[1]?.args).toEqual(["exec", `omp-bot-${botId}`, "timeout", "-k", "5", "15", "sleep", "30"]);
		expect(calls[1]?.timeoutMs).toBe(20_000);

		const preWrapped = await client.command(botId, ["timeout", "10", "sh", "-c", "sleep 30"]);
		expect(preWrapped.exitCode).toBe(124);
		expect(preWrapped.stderr).toContain("[timed out after 10s]");
		expect(calls[2]?.args).toEqual(["exec", `omp-bot-${botId}`, "timeout", "10", "sh", "-c", "sleep 30"]);
		expect(calls[2]?.timeoutMs).toBe(15_000);

		// Clamping bounds: tiny -> 1s, huge -> 600s
		await client.command(botId, ["echo", "hi"], undefined, { timeoutMs: 250 });
		expect(calls[3]?.args).toEqual(["exec", `omp-bot-${botId}`, "timeout", "-k", "5", "1", "echo", "hi"]);
		expect(calls[3]?.timeoutMs).toBe(6_000);

		await client.command(botId, ["echo", "hi"], undefined, { timeoutMs: 999_999_999 });
		expect(calls[4]?.args).toEqual(["exec", `omp-bot-${botId}`, "timeout", "-k", "5", "600", "echo", "hi"]);
		expect(calls[4]?.timeoutMs).toBe(605_000);
	});

	test("applyAgentSeed updates /omp-seed with 0 bots and smart-merges existing container DB & models.yml (B-P1-3)", async () => {
		const botId = "55555555-5555-4555-8555-555555555555";
		const hostSeedDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-host-seed-test-"));
		cleanups.push(() => fs.rm(hostSeedDir, { recursive: true, force: true }));

		// Seed existing container virtual filesystem with a remote-only provider + stale OAuth + broken schema_version=0
		const containerFiles = new Map<string, Uint8Array>();
		const enc = new TextEncoder();
		const dec = new TextDecoder();
		containerFiles.set(
			"/data/.omp/agent/agent.db",
			createAgentDbBytes({
				schemaVersion: 0,
				withFrecencyCols: true,
				rows: [
					{
						provider: "remote-only-prov",
						credentialType: "api_key",
						data: JSON.stringify({ key: "remote-secret" }),
						updatedAt: 1_700_000_000,
					},
					{
						provider: "openai",
						credentialType: "oauth",
						data: JSON.stringify({ access: "old-token", email: "user@example.com", expires: 1_700_000_100 }),
						updatedAt: 1_700_000_000,
					},
				],
			}),
		);
		containerFiles.set(
			"/data/.omp/agent/models.yml",
			enc.encode(
				"providers:\n  remote-custom:\n    baseUrl: https://remote.example/v1\n    models:\n      - id: remote-m1\n",
			),
		);

		const { client } = startTestSupervisor({
			seedDir: hostSeedDir,
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async args => {
				if (args[2] === "mkdir") return { stdout: "", stderr: "", exitCode: 0 };
				if (args[2] === "cat" && args[3] === "--" && args[4]) {
					const bytes = containerFiles.get(args[4]);
					if (!bytes) return { stdout: "", stderr: "No such file", exitCode: 1 };
					return { stdout: dec.decode(bytes), stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			runDockerBytes: async (args, stdin) => {
				if (args[2] === "cat" && args[3] === "--" && args[4]) {
					const bytes = containerFiles.get(args[4]);
					if (!bytes) return { stdout: new Uint8Array(), stderr: "No such file", exitCode: 1 };
					return { stdout: new Uint8Array(bytes), stderr: "", exitCode: 0 };
				}
				if (args[3] === "sh" && args[4] === "-c" && args[7] && stdin) {
					containerFiles.set(args[7], new Uint8Array(stdin));
					return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
				}
				return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
			},
		});

		const incomingDbBytes = createAgentDbBytes({
			schemaVersion: 0,
			withFrecencyCols: true,
			rows: [
				{
					provider: "openai",
					credentialType: "oauth",
					data: JSON.stringify({ access: "fresh-token", email: "user@example.com", expires: 1_800_000_000 }),
					updatedAt: 1_800_000_000,
				},
				{
					provider: "anthropic",
					credentialType: "api_key",
					data: JSON.stringify({ key: "sk-ant-new" }),
					updatedAt: 1_800_000_000,
				},
			],
		});
		const incomingModelsYml =
			"providers:\n  local-custom:\n    baseUrl: https://local.example/v1\n    models:\n      - id: local-m1\n";
		const seedB64 = buildTarGzBase64([
			{ name: "agent.db", content: incomingDbBytes },
			{ name: "models.yml", content: incomingModelsYml },
		]);

		// 1) With 0 botIds, applyAgentSeed MUST still update hostSeedDir (/omp-seed) and repair schema_version.
		await client.applyAgentSeed(seedB64, []);
		const hostDbPath = path.join(hostSeedDir, "agent.db");
		const hostDb = new Database(hostDbPath, { readonly: true });
		try {
			const ver = hostDb.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
			expect(ver.v).toBe(8);
			const providers = (
				hostDb.query("SELECT provider FROM auth_credentials ORDER BY provider").all() as Array<{ provider: string }>
			).map(r => r.provider);
			expect(providers).toEqual(["anthropic", "openai"]);
		} finally {
			hostDb.close();
		}
		const hostModels = await fs.readFile(path.join(hostSeedDir, "models.yml"), "utf8");
		expect(hostModels).toContain("local-custom");

		// 2) With an existing bot container, applyAgentSeed smart-merges container agent.db & models.yml without clobbering remote-only entries.
		await client.applyAgentSeed(seedB64, [botId]);
		const mergedContainerDbBytes = containerFiles.get("/data/.omp/agent/agent.db");
		expect(mergedContainerDbBytes).toBeDefined();
		const inspectPath = path.join(hostSeedDir, "container-merged.db");
		await fs.writeFile(inspectPath, mergedContainerDbBytes!);
		const containerDb = new Database(inspectPath, { readonly: true });
		try {
			const ver = containerDb.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
			expect(ver.v).toBe(8);
			const rows = containerDb
				.query("SELECT provider, data FROM auth_credentials ORDER BY provider")
				.all() as Array<{ provider: string; data: string }>;
			expect(rows.map(r => r.provider)).toEqual(["anthropic", "openai", "remote-only-prov"]);
			expect(rows.find(r => r.provider === "openai")?.data).toContain("fresh-token");
			expect(rows.find(r => r.provider === "remote-only-prov")?.data).toContain("remote-secret");
		} finally {
			containerDb.close();
		}

		const mergedContainerModels = dec.decode(containerFiles.get("/data/.omp/agent/models.yml")!);
		expect(mergedContainerModels).toContain("remote-custom");
		expect(mergedContainerModels).toContain("local-custom");
	});

	test("GET /containers/:id/files enforces realpath /data containment and skips symlinks (SB-P2-1)", async () => {
		const botId = "66666666-6666-4666-8666-666666666666";
		const capturedScripts: string[] = [];
		const { baseUrl, token } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async args => {
				// args = ["exec", container, "sh", "-c", listScript, "sh", targetPath]
				const script = args[4] ?? "";
				capturedScripts.push(script);
				const requested = args[6] ?? "";
				if (requested === "/data/workspace/escape-dir") {
					return { stdout: "", stderr: "Path escapes /data.\n", exitCode: 3 };
				}
				return { stdout: "file\treal.txt\t12\t1700000000\n", stderr: "", exitCode: 0 };
			},
		});

		const escapeRes = await fetch(
			`${baseUrl}/containers/${botId}/files?path=${encodeURIComponent("/data/workspace/escape-dir")}`,
			{ headers: { authorization: `Bearer ${token}` } },
		);
		expect(escapeRes.status).toBe(400);
		expect(await escapeRes.json()).toEqual({ error: "Path escapes /data." });
		expect(capturedScripts[0]).toContain("realpath -e");
		expect(capturedScripts[0]).toContain('[ ! -L "$1" ]');
		expect(capturedScripts[0]).toContain('[ -L "$f" ] && continue');

		const okRes = await fetch(`${baseUrl}/containers/${botId}/files?path=${encodeURIComponent("/data/workspace")}`, {
			headers: { authorization: `Bearer ${token}` },
		});
		expect(okRes.status).toBe(200);
		const body = (await okRes.json()) as { entries: Array<{ name: string }> };
		expect(body.entries.map(e => e.name)).toEqual(["real.txt"]);
	});

	test("writeContainerFileBytes replaces agent.db atomically via temp file + mv (SB-P2-2)", async () => {
		const botId = "77777777-7777-4777-8777-777777777777";
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-atomic-db-"));
		cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
		const realDbPath = path.join(tmpDir, "agent.db");
		await fs.writeFile(realDbPath, createAgentDbBytes({ rows: [] }), { mode: 0o600 });
		await fs.writeFile(`${realDbPath}-wal`, "stale-wal");
		await fs.writeFile(`${realDbPath}-shm`, "stale-shm");
		const beforeInode = (await fs.stat(realDbPath)).ino;

		const writeScripts: string[] = [];
		const { client } = startTestSupervisor({
			seedDir: path.join(tmpDir, "host-seed"),
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
			runDockerBytes: async (args, stdin) => {
				if (args[2] === "cat") {
					const target = args[4] === "/data/.omp/agent/agent.db" ? realDbPath : null;
					if (!target) return { stdout: new Uint8Array(), stderr: "ENOENT", exitCode: 1 };
					return { stdout: new Uint8Array(await fs.readFile(target)), stderr: "", exitCode: 0 };
				}
				if (args[3] === "sh" && args[4] === "-c" && args[7] === "/data/.omp/agent/agent.db" && stdin) {
					const script = args[5] ?? "";
					writeScripts.push(script);
					// Execute the exact supervisor atomic-write shell script against realDbPath!
					const child = Bun.spawn(["sh", "-c", script, "sh", realDbPath], {
						stdin: "pipe",
						stdout: "pipe",
						stderr: "pipe",
					});
					child.stdin.write(stdin);
					child.stdin.end();
					const [stdout, stderr, exitCode] = await Promise.all([
						new Response(child.stdout).arrayBuffer(),
						new Response(child.stderr).text(),
						child.exited,
					]);
					return { stdout: new Uint8Array(stdout), stderr, exitCode };
				}
				return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
			},
		});

		const seedB64 = buildTarGzBase64([
			{
				name: "agent.db",
				content: createAgentDbBytes({
					rows: [{ provider: "anthropic", credentialType: "api_key", data: JSON.stringify({ key: "sk-1" }) }],
				}),
			},
		]);
		await client.applyAgentSeed(seedB64, [botId]);

		expect(writeScripts.length).toBe(1);
		expect(writeScripts[0]).toContain("mv -f");
		const afterInode = (await fs.stat(realDbPath)).ino;
		// Atomic mv replaces the directory entry with a fresh inode instead of truncating the old inode in-place.
		expect(afterInode).not.toBe(beforeInode);
		expect(await fs.stat(`${realDbPath}-wal`).catch(() => null)).toBeNull();
		expect(await fs.stat(`${realDbPath}-shm`).catch(() => null)).toBeNull();
	});

	test("blocks PAX size desync/global headers, preserves non-ASCII PAX filenames, fails closed on symlink probe, and validates HTTP 400/413 (R8)", async () => {
		// 1) Non-ASCII PAX filename round-trips cleanly using UTF-8 byte lengths.
		const unicodePath = `${"文档/测试目录/".repeat(8)}报告.txt`;
		const packed = buildSafeTarGz([
			{ path: unicodePath, kind: "file", mode: 0o644, content: new TextEncoder().encode("你好世界") },
		]);
		const parsed = await parseSafeTarGz(packed);
		expect(parsed).toHaveLength(1);
		expect(parsed[0]?.path).toBe(unicodePath);
		expect(new TextDecoder().decode(parsed[0]!.content)).toBe("你好世界");

		// 2) PAX size=0 override mismatched with ustar size=512 (symlink-smuggling vector) MUST be rejected.
		const makeBlock = (name: string, size: number, typeFlag: string): Uint8Array => {
			const h = new Uint8Array(512);
			const enc = new TextEncoder();
			h.set(enc.encode(name), 0);
			h.set(enc.encode("0000644\0"), 100);
			h.set(enc.encode(`${size.toString(8).padStart(11, "0")}\0`), 124);
			h[156] = typeFlag.charCodeAt(0);
			h.set(enc.encode("ustar\x00"), 257);
			return h;
		};
		const paxSizeZero = new TextEncoder().encode("9 size=0\n");
		const paxPadded = new Uint8Array(512);
		paxPadded.set(paxSizeZero, 0);
		const smuggledTar = new Uint8Array(512 * 5);
		smuggledTar.set(makeBlock("PaxHeaders/evil", paxSizeZero.byteLength, "x"), 0);
		smuggledTar.set(paxPadded, 512);
		smuggledTar.set(makeBlock("decoy.txt", 512, "0"), 1024);
		smuggledTar.set(makeBlock("escape", 0, "2"), 1536);
		await expect(parseSafeTarGz(new Uint8Array(gzipSync(smuggledTar)))).rejects.toThrow(/PAX size/i);

		// 3) Global PAX header ('g') MUST be rejected.
		const globalTar = new Uint8Array(512 * 3);
		globalTar.set(makeBlock("pax_global_header", 0, "g"), 0);
		await expect(parseSafeTarGz(new Uint8Array(gzipSync(globalTar)))).rejects.toThrow(/global extended/i);

		// 4) Supervisor HTTP 400 on invalid JSON, invalid UUID, bad tar, and fail-closed extract-workspace probe.
		const botId = "88888888-8888-4888-8888-888888888888";
		const { baseUrl, token } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async () => ({ stdout: "", stderr: "permission denied", exitCode: 1 }),
		});
		const headers = { authorization: `Bearer ${token}` };

		const badJsonRes = await fetch(`${baseUrl}/containers`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: "{not-json",
		});
		expect(badJsonRes.status).toBe(400);

		const badIdRes = await fetch(`${baseUrl}/containers`, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ id: "not-a-uuid" }),
		});
		expect(badIdRes.status).toBe(400);

		const badTarRes = await fetch(`${baseUrl}/containers/${botId}/extract-workspace`, {
			method: "POST",
			headers,
			body: new Uint8Array([1, 2, 3, 4]),
		});
		expect(badTarRes.status).toBe(400);

		const failClosedProbe = await fetch(`${baseUrl}/containers/${botId}/extract-workspace`, {
			method: "POST",
			headers,
			body: new Blob([Uint8Array.from(packed)]),
		});
		expect(failClosedProbe.status).toBe(400);

		// 5) sanitizeSeedMcpJson strips oauth/auth secrets and URL userinfo credentials.
		const sanitized = JSON.parse(
			sanitizeSeedMcpJson(
				JSON.stringify({
					mcpServers: {
						s1: {
							url: "https://alice:topsecret@mcp.example.com/sse",
							oauth: { client_secret: "literal-cs", accessToken: "tok-123", clientId: "pub-id" },
						},
					},
				}),
			),
		) as { mcpServers: { s1: { url: string; oauth: Record<string, string> } } };
		expect(sanitized.mcpServers.s1.url).toBe("https://mcp.example.com/sse");
		expect(sanitized.mcpServers.s1.oauth.client_secret).toBeUndefined();
		expect(sanitized.mcpServers.s1.oauth.accessToken).toBeUndefined();
		expect(sanitized.mcpServers.s1.oauth.clientId).toBe("pub-id");
	});

	test("POST /containers/:id/file disables POSIX globbing so bracket/wildcard directory names never expand against cwd", async () => {
		const botId = "99999999-9999-4999-8999-999999999999";
		const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-supervisor-glob-")));
		cleanups.push(() => fs.rm(tmpRoot, { recursive: true, force: true }));
		const tmpData = path.join(tmpRoot, "data");
		const tmpCwd = path.join(tmpRoot, "cwd");
		await fs.mkdir(tmpData, { recursive: true });
		await fs.mkdir(tmpCwd, { recursive: true });
		// Decoy single-letter file in cwd: without `set -f`, `[id]` expands to `i`!
		await fs.writeFile(path.join(tmpCwd, "i"), "decoy");

		const { baseUrl, token } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDockerBytes: async (args, stdin) => {
				// Execute the exact writeScript generated by supervisor against tmpData in tmpCwd.
				// Shim GNU `realpath -e` on BSD/macOS test hosts while running the exact container script body.
				const realpathShim = 'realpath() { if [ "$1" = "-e" ]; then shift; fi; command realpath "$@"; }\n';
				const script = realpathShim + (args[5] ?? "").replaceAll("/data", tmpData);
				const safePath = (args[7] ?? "").replace(/^\/data(?=\/|$)/, tmpData);
				const child = Bun.spawn(["sh", "-c", script, "sh", safePath], {
					cwd: tmpCwd,
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
				if (stdin) child.stdin.write(stdin);
				child.stdin.end();
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).arrayBuffer(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				return { stdout: new Uint8Array(stdout), stderr, exitCode };
			},
		});

		const target = "/data/workspace/app/[id]/page.tsx";
		const res = await fetch(`${baseUrl}/containers/${botId}/file?path=${encodeURIComponent(target)}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			body: "export default function Page() { return null; }\n",
		});
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });

		const written = await fs.readFile(path.join(tmpData, "workspace/app/[id]/page.tsx"), "utf8");
		expect(written).toBe("export default function Page() { return null; }\n");
		expect(await fs.stat(path.join(tmpData, "workspace/app/i")).catch(() => null)).toBeNull();
	});

	test("rejects CR/LF in validateContainerFilePath and preserves trailing newlines in POST /containers/:id/file writeScript", async () => {
		expect(validateContainerFilePath("/data/evil\n/target")).toBeNull();
		expect(validateContainerFilePath("/data/evil\r/target")).toBeNull();
		expect(validateContainerFilePath("/data/file\n")).toBeNull();
		expect(validateContainerFilePath("/data/file\r")).toBeNull();
		expect(validateContainerFilePath("/data/workspace/ok.txt")).toBe("/data/workspace/ok.txt");

		const botId = "88888888-8888-4888-8888-888888888888";
		const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-supervisor-nl-")));
		cleanups.push(() => fs.rm(tmpRoot, { recursive: true, force: true }));
		const tmpData = path.join(tmpRoot, "data");
		const tmpOutside = path.join(tmpRoot, "outside");
		await fs.mkdir(tmpData, { recursive: true });
		await fs.mkdir(tmpOutside, { recursive: true });
		// Symlink whose name ends with a literal newline pointing outside /data.
		await fs.symlink(tmpOutside, path.join(tmpData, "evil\n"));

		let capturedWriteScript = "";
		let dockerCalls = 0;
		const { baseUrl, token } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDockerBytes: async (args, stdin) => {
				dockerCalls += 1;
				capturedWriteScript = args[5] ?? "";
				const realpathShim = 'realpath() { if [ "$1" = "-e" ]; then shift; fi; command realpath "$@"; }\n';
				const script = realpathShim + capturedWriteScript.replaceAll("/data", tmpData);
				const safePath = (args[7] ?? "").replace(/^\/data(?=\/|$)/, tmpData);
				const child = Bun.spawn(["sh", "-c", script, "sh", safePath], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
				if (stdin) child.stdin.write(stdin);
				child.stdin.end();
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).arrayBuffer(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				return { stdout: new Uint8Array(stdout), stderr, exitCode };
			},
		});

		// 1) HTTP endpoint rejects %0A and %0D before ever invoking docker.
		for (const rawEncoded of ["/data/evil%0A/target", "/data/evil%0D/target"]) {
			const badRes = await fetch(`${baseUrl}/containers/${botId}/file?path=${rawEncoded}`, {
				method: "POST",
				headers: { authorization: `Bearer ${token}` },
				body: "pwned",
			});
			expect(badRes.status).toBe(400);
		}
		expect(dockerCalls).toBe(0);

		// 2) Trigger a normal write to capture the exact writeScript, then verify defense-in-depth:
		//    even if a newline-suffixed symlink path reached writeScript directly, parameter expansion
		//    preserves the trailing newline so the symlink guard refuses it instead of writing outside /data.
		const okRes = await fetch(`${baseUrl}/containers/${botId}/file?path=${encodeURIComponent("/data/ok.txt")}`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}` },
			body: "hello",
		});
		expect(okRes.status).toBe(200);
		expect(capturedWriteScript.length).toBeGreaterThan(0);

		const realpathShim = 'realpath() { if [ "$1" = "-e" ]; then shift; fi; command realpath "$@"; }\n';
		const directScript = realpathShim + capturedWriteScript.replaceAll("/data", tmpData);
		const child = Bun.spawn(["sh", "-c", directScript, "sh", `${tmpData}/evil\n/escape.txt`], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		child.stdin.write("escaped");
		child.stdin.end();
		const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
		expect(exitCode).not.toBe(0);
		expect(stderr).toMatch(/symlink|escapes|invalid/i);
		expect(await fs.stat(path.join(tmpOutside, "escape.txt")).catch(() => null)).toBeNull();
	});

	test("resolveBotDnsArgs validates IPs, deduplicates, and caps to 3 DNS servers", () => {
		expect(resolveBotDnsArgs("")).toEqual([]);
		expect(resolveBotDnsArgs("not-an-ip deadbeef 999.999.999.999 1.1.1.1, 8.8.8.8 1.1.1.1 9.9.9.9 4.2.2.1")).toEqual([
			"--dns",
			"1.1.1.1",
			"--dns",
			"8.8.8.8",
			"--dns",
			"9.9.9.9",
		]);
		expect(resolveBotDnsArgs("2606:4700:4700::1111 1.1.1.1")).toEqual([
			"--dns",
			"2606:4700:4700::1111",
			"--dns",
			"1.1.1.1",
		]);
	});

	test("POST /containers/:id/reset with pull=true aborts before rm -f if docker pull fails", async () => {
		const botId = "99999999-9999-4999-9999-999999999999";
		const dockerCommands: string[][] = [];
		const { baseUrl, token } = startTestSupervisor({
			runDocker: async args => {
				dockerCommands.push(args);
				if (args[0] === "pull") {
					return { stdout: "", stderr: "network unreachable", exitCode: 1 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		});

		const res = await fetch(`${baseUrl}/containers/${botId}/reset`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": "application/json",
			},
			body: JSON.stringify({ profile: "desktop", pull: true }),
		});
		expect(res.status).toBe(500);
		expect(dockerCommands.length).toBe(1);
		expect(dockerCommands[0]?.[0]).toBe("pull");
		expect(dockerCommands.some(cmd => cmd[0] === "rm")).toBe(false);
	});

	test("POST /containers/:id/extract-workspace allows unrelated workspace symlinks while rejecting target symlinks", async () => {
		const botId = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
		const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-supervisor-ws-")));
		cleanups.push(() => fs.rm(tmpRoot, { recursive: true, force: true }));
		const tmpWs = path.join(tmpRoot, "workspace");
		const tmpOutside = path.join(tmpRoot, "outside");
		await fs.mkdir(path.join(tmpWs, "node_modules/.bin"), { recursive: true });
		await fs.mkdir(tmpOutside, { recursive: true });
		await fs.writeFile(path.join(tmpWs, "node_modules/tool.js"), "// tool\n");
		// Unrelated project symlink (e.g. npm/bun bin link) must NOT block extracting other workspace files.
		await fs.symlink("../tool.js", path.join(tmpWs, "node_modules/.bin/tool"));
		// Escape symlink inside workspace pointing outside /data/workspace.
		await fs.symlink(tmpOutside, path.join(tmpWs, "escape-link"));

		const { baseUrl, token } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDockerBytes: async (args, stdin) => {
				const rawScript = args[5] ?? "";
				const realpathShim = 'realpath() { if [ "$1" = "-e" ]; then shift; fi; command realpath "$@"; }\n';
				const script = realpathShim + rawScript.replaceAll("/data/workspace", tmpWs);
				const patchedStdin =
					stdin && rawScript.includes("while IFS= read -r target")
						? new TextEncoder().encode(new TextDecoder().decode(stdin).replaceAll("/data/workspace", tmpWs))
						: stdin;
				const child = Bun.spawn(["sh", "-c", script], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
				if (patchedStdin) child.stdin.write(patchedStdin);
				child.stdin.end();
				const [stdout, stderr, exitCode] = await Promise.all([
					new Response(child.stdout).arrayBuffer(),
					new Response(child.stderr).text(),
					child.exited,
				]);
				return { stdout: new Uint8Array(stdout), stderr, exitCode };
			},
		});

		// 1) Safe file extraction succeeds even though node_modules/.bin/tool symlink exists.
		const okArchive = Buffer.from(
			buildTarGzBase64([{ name: "src/app.ts", content: "export const ok = 1;\n" }]),
			"base64",
		);
		const okRes = await fetch(`${baseUrl}/containers/${botId}/extract-workspace`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/gzip" },
			body: okArchive,
		});
		expect(okRes.status).toBe(200);
		expect(await fs.readFile(path.join(tmpWs, "src/app.ts"), "utf8")).toBe("export const ok = 1;\n");

		// 2) Extracting through an ancestor symlink is still rejected with HTTP 400.
		const badArchive = Buffer.from(buildTarGzBase64([{ name: "escape-link/pwn.txt", content: "bad" }]), "base64");
		const badRes = await fetch(`${baseUrl}/containers/${botId}/extract-workspace`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/gzip" },
			body: badArchive,
		});
		expect(badRes.status).toBe(400);
		expect(await fs.stat(path.join(tmpOutside, "pwn.txt")).catch(() => null)).toBeNull();
	});

	test("validates >4 KB stdout lines via JSON.parse so malformed brace lines are wrapped as logs, not raw frames", async () => {
		const botId = "44444444-4444-4444-8444-444444444444";
		const pad = "x".repeat(5000);
		const validLarge = JSON.stringify({ type: "custom_large", payload: pad });
		const malformedLarge = `{"type":"broken_large","payload":"${pad}" unescaped_garbage }`;
		const script = [
			'console.log(JSON.stringify({ type: "ready" }));',
			'console.log(JSON.stringify({ type: "response", id: "bot-negotiate", command: "negotiate_protocol", success: true, data: {} }));',
			`console.log(${JSON.stringify(validLarge)});`,
			`console.log(${JSON.stringify(malformedLarge)});`,
		].join("\n");

		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			spawnExec: () =>
				Bun.spawn([process.execPath, "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" }),
		});

		const frames: Array<Record<string, unknown>> = [];
		const closed = Promise.withResolvers<void>();
		await client.connectExec(
			makeBot(botId),
			"r".repeat(43),
			frame => {
				if (frame && typeof frame === "object") frames.push(frame as Record<string, unknown>);
			},
			() => closed.resolve(),
		);
		await closed.promise;

		expect(frames.some(f => f.type === "custom_large" && f.payload === pad)).toBe(true);
		expect(frames.some(f => f.type === "broken_large")).toBe(false);
		expect(
			frames.some(
				f =>
					f.type === "log" && f.level === "info" && typeof f.message === "string" && f.message === malformedLarge,
			),
		).toBe(true);
	});

	test("ensureContainerImage inspects local image and explicitly pulls with 300s timeout when missing", async () => {
		const image = "ghcr.io/nornzach/omp-bot-desktop:latest";
		const calls: Array<{ args: string[]; timeoutMs?: number }> = [];

		// 1. Image already cached locally -> inspect succeeds, no pull invoked.
		await ensureContainerImage(image, false, async (args, _stdin, timeoutMs) => {
			calls.push({ args, timeoutMs });
			return { stdout: "[]", stderr: "", exitCode: 0 };
		});
		expect(calls).toEqual([{ args: ["image", "inspect", image], timeoutMs: 15_000 }]);

		// 2. Image missing locally -> inspect fails, explicit pull invoked with 300_000ms timeout.
		calls.length = 0;
		await ensureContainerImage(image, false, async (args, _stdin, timeoutMs) => {
			calls.push({ args, timeoutMs });
			if (args[0] === "image") return { stdout: "", stderr: "No such image", exitCode: 1 };
			return { stdout: "Pulled", stderr: "", exitCode: 0 };
		});
		expect(calls).toEqual([
			{ args: ["image", "inspect", image], timeoutMs: 15_000 },
			{ args: ["pull", image], timeoutMs: 300_000 },
		]);

		// 3. forcePull=true -> pulls directly with 300_000ms timeout without inspect.
		calls.length = 0;
		await ensureContainerImage(image, true, async (args, _stdin, timeoutMs) => {
			calls.push({ args, timeoutMs });
			return { stdout: "Pulled", stderr: "", exitCode: 0 };
		});
		expect(calls).toEqual([{ args: ["pull", image], timeoutMs: 300_000 }]);
	});

	test("POST /containers/:id/command passes -e KEY without =SECRET on argv and provides values via process env (P1-3)", async () => {
		const botId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
		const calls: Array<{ args: string[]; stdin?: string; timeoutMs?: number; extraEnv?: Record<string, string> }> =
			[];
		const { baseUrl, token, client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async (args, stdin, timeoutMs, extraEnv) => {
				calls.push({ args, stdin, timeoutMs, extraEnv });
				return { stdout: "ok\n", stderr: "", exitCode: 0 };
			},
		});

		const secretVal = "sk-super-secret-vault-value-999";
		// 1) New options-object signature: command(botId, args, { stdin, timeoutMs, env })
		const res1 = await client.command(botId, ["sh", "-c", "echo $VAULT_API_KEY"], {
			stdin: "input-line\n",
			timeoutMs: 12_000,
			env: { VAULT_API_KEY: secretVal, _OTHER_2: "val2" },
		});
		expect(res1.exitCode).toBe(0);
		expect(calls[0]?.args).toEqual([
			"exec",
			"-i",
			"-e",
			"VAULT_API_KEY",
			"-e",
			"_OTHER_2",
			`omp-bot-${botId}`,
			"timeout",
			"-k",
			"5",
			"12",
			"sh",
			"-c",
			"echo $VAULT_API_KEY",
		]);
		expect(calls[0]?.args.join(" ")).not.toContain(secretVal);
		expect(calls[0]?.args.join(" ")).not.toContain("=");
		expect(calls[0]?.stdin).toBe("input-line\n");
		expect(calls[0]?.extraEnv).toEqual({ VAULT_API_KEY: secretVal, _OTHER_2: "val2" });

		// 2) Backwards-compatible 4-arg signature with env in options
		const res2 = await client.command(botId, ["env"], undefined, {
			timeoutMs: 8_000,
			env: { GH_TOKEN: "ghp_secret_abc" },
		});
		expect(res2.exitCode).toBe(0);
		expect(calls[1]?.args).toEqual(["exec", "-e", "GH_TOKEN", `omp-bot-${botId}`, "timeout", "-k", "5", "8", "env"]);
		expect(calls[1]?.extraEnv).toEqual({ GH_TOKEN: "ghp_secret_abc" });

		// 3) Reject invalid env keys and NUL-byte values with HTTP 400
		const badKeyRes = await fetch(`${baseUrl}/containers/${botId}/command`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ args: ["true"], env: { "bad-key": "1" } }),
		});
		expect(badKeyRes.status).toBe(400);

		const nulValRes = await fetch(`${baseUrl}/containers/${botId}/command`, {
			method: "POST",
			headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
			body: JSON.stringify({ args: ["true"], env: { GOOD_KEY: "bad\0val" } }),
		});
		expect(nulValRes.status).toBe(400);
	});

	test("apply-seed with models.yml only never reads or writes /data/.omp/agent/agent.db (P1-2)", async () => {
		const botId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
		const hostSeedDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-models-only-seed-"));
		cleanups.push(() => fs.rm(hostSeedDir, { recursive: true, force: true }));

		const touchedPaths: string[] = [];
		const { client } = startTestSupervisor({
			seedDir: hostSeedDir,
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async args => {
				if (args[2] === "cat" && args[3] === "--" && args[4]) {
					touchedPaths.push(`read:${args[4]}`);
					return { stdout: "", stderr: "No such file", exitCode: 1 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			runDockerBytes: async args => {
				if (args[2] === "cat" && args[3] === "--" && args[4]) {
					touchedPaths.push(`readBytes:${args[4]}`);
					return { stdout: new Uint8Array([1, 2, 3]), stderr: "", exitCode: 0 };
				}
				if (args[3] === "sh" && args[4] === "-c" && args[7]) {
					touchedPaths.push(`writeBytes:${args[7]}`);
				}
				return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
			},
		});

		const modelsOnlySeed = buildTarGzBase64([
			{ name: "models.yml", content: "providers:\n  only-models:\n    baseUrl: https://m.example/v1\n" },
		]);
		await client.applyAgentSeed(modelsOnlySeed, [botId], { preferSeed: true });

		expect(touchedPaths).toContain("writeBytes:/data/.omp/agent/models.yml");
		expect(touchedPaths.some(entry => entry.includes("agent.db"))).toBe(false);
	});

	test("connectExec with empty routineToken omits header and supervisor accepts absent/empty routine token (R3-P0-1)", async () => {
		const botId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
		let receivedArgs: string[] = [];
		const { baseUrl, token, client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			spawnExec: (_container, args) => {
				receivedArgs = args;
				const script = [
					'const rl = require("node:readline").createInterface({ input: process.stdin });',
					'rl.on("line", line => {',
					"  try {",
					"    const msg = JSON.parse(line);",
					'    if (msg.type === "negotiate_protocol") {',
					'      console.log(JSON.stringify({ type: "response", id: msg.id, command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } }));',
					"    }",
					"  } catch {}",
					"});",
					'console.log(JSON.stringify({ type: "ready" }));',
				].join("\n");
				return Bun.spawn([process.execPath, "-e", script], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
			},
		});

		// 1) SupervisorClient.connectExec with empty routineToken ("") succeeds without HTTP 400.
		const readySeen = Promise.withResolvers<void>();
		const session = await client.connectExec(
			makeBot(botId),
			"",
			frame => {
				if (typeof frame === "object" && frame !== null && (frame as { type?: unknown }).type === "ready") {
					readySeen.resolve();
				}
			},
			() => {},
		);
		await readySeen.promise;
		session.close();
		expect(receivedArgs.join(" ")).not.toContain("OMP_BOT_ROUTINE_TOKEN=");

		// 2) Direct HTTP probe with empty header value is treated as absent rather than 400.
		const probeRes = await fetch(`${baseUrl}/containers/${botId}/exec`, {
			headers: {
				authorization: `Bearer ${token}`,
				"x-omp-bot-routine-token": "",
			},
		});
		// Fails at WebSocket upgrade (500), NOT 400 Invalid routine callback token.
		expect(probeRes.status).toBe(500);
	});

	test("buildContainerProxyEnvArgs always merges internal Docker/loopback hosts into NO_PROXY and no_proxy (P0-16)", () => {
		const args = buildContainerProxyEnvArgs({
			HTTP_PROXY: "http://proxy.corp:8080",
			NO_PROXY: "corp.internal,localhost",
			no_proxy: "10.0.0.0/8",
		});
		const noProxyUpper = args[args.indexOf("-e") >= 0 ? args.findIndex(v => v.startsWith("NO_PROXY=")) : -1] ?? "";
		const noProxyLower = args[args.findIndex(v => v.startsWith("no_proxy="))] ?? "";
		expect(args).toContain("HTTP_PROXY=http://proxy.corp:8080");
		for (const required of [
			"corp.internal",
			"10.0.0.0/8",
			"127.0.0.1",
			"localhost",
			"::1",
			"omp-bot-host-supervisor",
			"supervisor",
			"host",
		]) {
			expect(noProxyUpper).toContain(required);
			expect(noProxyLower).toContain(required);
		}
		// Deduplicates localhost
		expect(
			noProxyUpper
				.slice("NO_PROXY=".length)
				.split(",")
				.filter(item => item === "localhost"),
		).toHaveLength(1);
	});

	test("provisionBotGatewayAuth smart-merges providers.gateway with existing models.yml/models.yaml atomically (P1-27)", async () => {
		const botId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gateway-auth-"));
		cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
		const clientsFile = path.join(tmpDir, "clients.json");
		const prevUrl = process.env.OMP_BOT_AUTH_GATEWAY_URL;
		const prevClients = process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE;
		process.env.OMP_BOT_AUTH_GATEWAY_URL = "http://127.0.0.1:43123";
		process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE = clientsFile;
		cleanups.push(() => {
			if (prevUrl === undefined) delete process.env.OMP_BOT_AUTH_GATEWAY_URL;
			else process.env.OMP_BOT_AUTH_GATEWAY_URL = prevUrl;
			if (prevClients === undefined) delete process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE;
			else process.env.OMP_BOT_AUTH_GATEWAY_CLIENTS_FILE = prevClients;
		});

		const containerFiles = new Map<string, string>([
			[
				"/data/.omp/agent/models.yml",
				"providers:\n  custom-local:\n    baseUrl: https://custom.local/v1\n    models:\n      - id: m1\n",
			],
			[
				"/data/.omp/agent/models.yaml",
				"providers:\n  legacy-yaml:\n    baseUrl: https://legacy.local/v1\n    models:\n      - id: m2\n",
			],
		]);
		const writeCalls: Array<{ script: string; target: string; body: string }> = [];

		await provisionBotGatewayAuth(
			`omp-bot-${botId}`,
			botId,
			async args => {
				if (args[0] === "inspect") return { stdout: "true\n", stderr: "", exitCode: 0 };
				if (args[2] === "cat" && args[3] === "--" && args[4]) {
					const text = containerFiles.get(args[4]);
					if (text === undefined) return { stdout: "", stderr: "ENOENT", exitCode: 1 };
					return { stdout: text, stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			async (args, stdin) => {
				if (args[3] === "sh" && args[4] === "-c" && args[7] && stdin) {
					writeCalls.push({
						script: args[5] ?? "",
						target: args[7],
						body: new TextDecoder().decode(stdin),
					});
				}
				return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
			},
		);

		expect(writeCalls).toHaveLength(1);
		expect(writeCalls[0]?.target).toBe("/data/.omp/agent/models.yml");
		expect(writeCalls[0]?.script).toContain("mv -f");
		expect(writeCalls[0]?.body).toContain("custom-local");
		expect(writeCalls[0]?.body).toContain("legacy-yaml");
		expect(writeCalls[0]?.body).toContain("gateway:");
		expect(writeCalls[0]?.body).toContain("http://127.0.0.1:43123");
		const clients = JSON.parse(await fs.readFile(clientsFile, "utf8")) as Record<string, { tokenSha256: string }>;
		expect(clients[`bot-${botId}`]?.tokenSha256).toMatch(/^[a-f0-9]{64}$/);
	});

	test("connectExec emits real crossInstance overlay flag and skips --model default (P1-76 / P1-77)", async () => {
		const botId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
		const capturedArgs: string[][] = [];
		const capturedOverlays: string[] = [];
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async (args, stdin) => {
				if (args.some(a => /^\/tmp\/omp-bot-overlay-[0-9a-f-]+\.yml$/.test(a)) && typeof stdin === "string") {
					capturedOverlays.push(stdin);
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			spawnExec: (_container, args) => {
				capturedArgs.push(args);
				return Bun.spawn([process.execPath, "-e", 'console.log(JSON.stringify({ type: "ready" }));'], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
			},
		});

		const runOnce = async (botOverrides: Partial<BotProfile>) => {
			const done = Promise.withResolvers<void>();
			await client.connectExec(
				{ ...makeBot(botId), ...botOverrides },
				"",
				() => {},
				() => done.resolve(),
			);
			await done.promise;
		};

		await runOnce({ model: "default", crossInstance: true });
		await runOnce({ model: "anthropic/claude-sonnet-4", crossInstance: false });

		expect(capturedOverlays[0]).toContain("crossInstance: true");
		expect(capturedArgs[0]?.join(" ") ?? "").not.toContain("--model");

		expect(capturedOverlays[1]).toContain("crossInstance: false");
		expect(capturedArgs[1]?.join(" ") ?? "").toContain("--model=anthropic/claude-sonnet-4");
	});

	test("SupervisorClient preserves rpc_chunk reassembly across interleaved log & malformed frames and includes compaction/stream events (P1-73 / P1-79 / W2-21)", async () => {
		expect(BOT_EVENT_FILTER_TYPES).toContain("manual_compaction_start");
		expect(BOT_EVENT_FILTER_TYPES).toContain("manual_compaction_end");
		expect(BOT_EVENT_FILTER_TYPES).toContain("tool_stream_update");

		const botId = "12121212-1212-4121-8121-121212121212";
		const bigPayloadObj = { type: "big_result", marker: "REASSEMBLED_OK", pad: "a".repeat(1_100_000) };
		const bigBuf = Buffer.from(JSON.stringify(bigPayloadObj), "utf8");
		const chunkSize = 262_144;
		const chunkBuffers: Buffer[] = [];
		for (let offset = 0; offset < bigBuf.byteLength; offset += chunkSize) {
			chunkBuffers.push(bigBuf.subarray(offset, Math.min(offset + chunkSize, bigBuf.byteLength)));
		}
		const chunkFrames = chunkBuffers.map((buf, index) => ({
			type: "rpc_chunk",
			chunkId: "chk-interleave-1",
			index,
			count: chunkBuffers.length,
			byteLength: bigBuf.byteLength,
			data: buf.toString("base64"),
		}));

		// Spawn a dummy process that emits chunk 0..1, then stderr/stdout log noise (JSON log + malformed line), then remaining chunks!
		const tmpScriptDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-chunk-test-"));
		cleanups.push(() => fs.rm(tmpScriptDir, { recursive: true, force: true }));
		const chunksFile = path.join(tmpScriptDir, "chunks.json");
		await fs.writeFile(chunksFile, JSON.stringify(chunkFrames), "utf8");

		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			spawnExec: () =>
				Bun.spawn(
					[
						process.execPath,
						"-e",
						`
const fs = require("node:fs");
const chunks = JSON.parse(fs.readFileSync(${JSON.stringify(chunksFile)}, "utf8"));
console.log(JSON.stringify({ type: "ready" }));
console.log(JSON.stringify({ type: "response", id: "bot-negotiate", command: "negotiate_protocol", success: true, data: { protocolVersion: 2 } }));
console.log(JSON.stringify(chunks[0]));
console.error("interleaved stderr log line during chunk stream");
console.log("non-json stdout warning line during chunk stream");
for (let i = 1; i < chunks.length; i += 1) {
  console.log(JSON.stringify(chunks[i]));
}
`,
					],
					{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
				),
		});

		const received: Array<Record<string, unknown>> = [];
		const closed = Promise.withResolvers<void>();
		await client.connectExec(
			makeBot(botId),
			"",
			frame => {
				if (frame && typeof frame === "object") received.push(frame as Record<string, unknown>);
			},
			() => closed.resolve(),
		);
		await closed.promise;

		const reassembled = received.find(f => f.type === "big_result");
		expect(reassembled?.marker).toBe("REASSEMBLED_OK");
		expect(String(reassembled?.pad ?? "").length).toBe(1_100_000);
	});

	test("applyAgentSeed merges existing models.yaml and threads preferSeed through mcp.json, config.yml, and skills (P1-31)", async () => {
		const botId = "34343434-3434-4343-8343-343434343434";
		const hostSeedDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prefer-seed-host-"));
		cleanups.push(() => fs.rm(hostSeedDir, { recursive: true, force: true }));
		await fs.writeFile(
			path.join(hostSeedDir, "models.yaml"),
			"providers:\n  host-yaml-prov:\n    baseUrl: https://host-yaml.example/v1\n    models:\n      - id: hy-1\n",
		);
		await fs.writeFile(path.join(hostSeedDir, "config.yml"), "theme: remote-host\n");
		await fs.writeFile(
			path.join(hostSeedDir, "mcp.json"),
			JSON.stringify({ mcpServers: { shared: { url: "https://remote-mcp.example/sse" } } }),
		);
		await fs.mkdir(path.join(hostSeedDir, "skills/demo"), { recursive: true });
		await fs.writeFile(path.join(hostSeedDir, "skills/demo/SKILL.md"), "remote-skill-v1");

		const containerFiles = new Map<string, Uint8Array>();
		const enc = new TextEncoder();
		const dec = new TextDecoder();
		containerFiles.set(
			"/data/.omp/agent/models.yaml",
			enc.encode("providers:\n  container-yaml-prov:\n    baseUrl: https://container-yaml.example/v1\n"),
		);
		containerFiles.set("/data/.omp/agent/config.yml", enc.encode("theme: container-original\n"));
		containerFiles.set(
			"/data/.omp/agent/mcp.json",
			enc.encode(JSON.stringify({ mcpServers: { shared: { url: "https://container-mcp.example/sse" } } })),
		);
		containerFiles.set("/data/.omp/agent/skills/demo/SKILL.md", enc.encode("container-skill-v1"));

		const { client } = startTestSupervisor({
			seedDir: hostSeedDir,
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async args => {
				if (args[2] === "cat" && args[3] === "--" && args[4]) {
					const bytes = containerFiles.get(args[4]);
					if (!bytes) return { stdout: "", stderr: "ENOENT", exitCode: 1 };
					return { stdout: dec.decode(bytes), stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			runDockerBytes: async (args, stdin) => {
				if (args[3] === "sh" && args[4] === "-c" && stdin) {
					const script = args[5] ?? "";
					const target = args[7];
					if (target) {
						const onlyIfMissing = script.includes('if [ ! -s "$1" ]; then');
						if (!onlyIfMissing || !containerFiles.has(target)) {
							containerFiles.set(target, new Uint8Array(stdin));
						}
					} else if (script.includes("tar -xzf -")) {
						const onlyIfMissing = script.includes('if [ ! -e "$dst" ]');
						const extracted = await parseSafeTarGz(stdin);
						for (const entry of extracted) {
							if (entry.kind !== "file") continue;
							const dst = `/data/.omp/agent/${entry.path}`;
							if (!onlyIfMissing || !containerFiles.has(dst)) {
								containerFiles.set(dst, new Uint8Array(entry.content));
							}
						}
					}
				}
				return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
			},
		});

		const seedB64 = buildTarGzBase64([
			{
				name: "models.yml",
				content: "providers:\n  seed-prov:\n    baseUrl: https://seed.example/v1\n",
			},
			{ name: "config.yml", content: "theme: seed-override\n" },
			{
				name: "mcp.json",
				content: JSON.stringify({ mcpServers: { shared: { url: "https://seed-mcp.example/sse" } } }),
			},
			{ name: "skills/demo/SKILL.md", content: "seed-skill-v2" },
		]);

		// 1) preferSeed: false -> preserves existing host & container config/mcp/skills while merging models.yaml + seed models.yml.
		await client.applyAgentSeed(seedB64, [botId], { preferSeed: false });
		expect(await fs.readFile(path.join(hostSeedDir, "models.yml"), "utf8")).toContain("host-yaml-prov");
		expect(await fs.readFile(path.join(hostSeedDir, "models.yml"), "utf8")).toContain("seed-prov");
		expect(await fs.readFile(path.join(hostSeedDir, "config.yml"), "utf8")).toBe("theme: remote-host\n");
		expect(await fs.readFile(path.join(hostSeedDir, "skills/demo/SKILL.md"), "utf8")).toBe("remote-skill-v1");
		expect(dec.decode(containerFiles.get("/data/.omp/agent/models.yml")!)).toContain("container-yaml-prov");
		expect(dec.decode(containerFiles.get("/data/.omp/agent/models.yml")!)).toContain("seed-prov");
		expect(dec.decode(containerFiles.get("/data/.omp/agent/config.yml")!)).toBe("theme: container-original\n");
		expect(dec.decode(containerFiles.get("/data/.omp/agent/mcp.json")!)).toContain("container-mcp.example");
		expect(dec.decode(containerFiles.get("/data/.omp/agent/skills/demo/SKILL.md")!)).toBe("container-skill-v1");

		// 2) preferSeed: true -> overrides host & container config/mcp/skills.
		await client.applyAgentSeed(seedB64, [botId], { preferSeed: true });
		expect(await fs.readFile(path.join(hostSeedDir, "config.yml"), "utf8")).toBe("theme: seed-override\n");
		expect(await fs.readFile(path.join(hostSeedDir, "mcp.json"), "utf8")).toContain("seed-mcp.example");
		expect(await fs.readFile(path.join(hostSeedDir, "skills/demo/SKILL.md"), "utf8")).toBe("seed-skill-v2");
		expect(dec.decode(containerFiles.get("/data/.omp/agent/config.yml")!)).toBe("theme: seed-override\n");
		expect(dec.decode(containerFiles.get("/data/.omp/agent/mcp.json")!)).toContain("seed-mcp.example");
		expect(dec.decode(containerFiles.get("/data/.omp/agent/skills/demo/SKILL.md")!)).toBe("seed-skill-v2");
	});

	test("File CRUD routes (mkdir, renameFile, deleteFile) validate paths, guard protected roots, and run safely (F-30)", async () => {
		const botId = "f3030303-1111-4111-8111-303030303030";
		const dockerCommands: string[][] = [];
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async args => {
				dockerCommands.push(args);
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		});

		await client.mkdir(botId, "/data/workspace/new-folder");
		await client.renameFile(botId, "/data/workspace/old.txt", "/data/workspace/new-folder/new.txt");
		await client.deleteFile(botId, "/data/workspace/new-folder", { recursive: true });

		expect(dockerCommands.length).toBe(3);
		expect(dockerCommands[0]?.join(" ")).toContain("/data/workspace/new-folder");
		expect(dockerCommands[1]?.join(" ")).toContain("/data/workspace/old.txt");
		expect(dockerCommands[1]?.join(" ")).toContain("/data/workspace/new-folder/new.txt");
		expect(dockerCommands[2]?.join(" ")).toContain("rm -rf");

		// Protected roots must be rejected with HTTP 400 before running docker
		const beforeCount = dockerCommands.length;
		await expect(client.deleteFile(botId, "/data/workspace", { recursive: true })).rejects.toThrow(/400|protected/i);
		await expect(client.deleteFile(botId, "/data", { recursive: true })).rejects.toThrow(/400|protected/i);
		await expect(client.renameFile(botId, "/data/workspace", "/data/other")).rejects.toThrow(/400|protected/i);
		expect(dockerCommands.length).toBe(beforeCount);
	});

	test("Interactive PTY WebSocket bridge supports input, resize, pause/resume, output coalescing, and exit (F-29)", async () => {
		const botId = "f2929292-2222-4222-8222-292929292929";
		const receivedInputs: string[] = [];
		const receivedResizes: Array<{ cols: number; rows: number }> = [];
		const termHook: { onData?: (chunk: Uint8Array) => void } = {};
		const exitDeferred = Promise.withResolvers<number>();
		let killed = false;

		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			spawnTerminal: (_container, _args, termOpts) => {
				termHook.onData = termOpts.onData;
				const fakeTerminal = {
					closed: false,
					write(data: string | Uint8Array) {
						const text = typeof data === "string" ? data : new TextDecoder().decode(data);
						receivedInputs.push(text);
						termOpts.onData(new TextEncoder().encode(`echo:${text}`));
						return text.length;
					},
					resize(cols: number, rows: number) {
						receivedResizes.push({ cols, rows });
					},
					close() {
						fakeTerminal.closed = true;
					},
				};
				return {
					terminal: fakeTerminal,
					exited: exitDeferred.promise,
					kill() {
						killed = true;
						exitDeferred.resolve(0);
					},
				} as unknown as Subprocess;
			},
		});

		const outputs: string[] = [];
		const gotEcho = Promise.withResolvers<void>();
		const gotExit = Promise.withResolvers<number>();

		const session = await client.openTerminal(
			botId,
			{ cols: 90, rows: 28, shell: "bash" },
			{
				onOutput: data => {
					outputs.push(data);
					if (outputs.join("").includes("echo:pwd\n")) {
						gotEcho.resolve();
					}
				},
				onExit: code => {
					gotExit.resolve(code);
				},
			},
		);

		session.resize(120, 40);
		session.pause();
		termHook.onData?.(new TextEncoder().encode("paused-chunk-"));
		await Bun.sleep(30);
		// While paused, output is buffered on the supervisor until resume()
		expect(outputs.join("")).not.toContain("paused-chunk-");
		session.resume();
		session.write("pwd\n");

		await gotEcho.promise;
		expect(outputs.join("")).toContain("paused-chunk-");
		expect(outputs.join("")).toContain("echo:pwd\n");
		expect(receivedInputs).toContain("pwd\n");
		expect(receivedResizes).toContainEqual({ cols: 120, rows: 40 });

		exitDeferred.resolve(0);
		expect(await gotExit.promise).toBe(0);
		session.close();
		expect(killed).toBe(false);
	});

	test("DELETE /file and POST /files/rename reject symlink parents and protected roots after realpath resolution (RT3-06)", async () => {
		const botId = "f3063063-3063-4306-8306-306306306306";
		const capturedScripts: Array<{ op: string; script: string; args: string[] }> = [];
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async args => {
				if (args[2] === "sh" && args[3] === "-c" && typeof args[4] === "string") {
					const script = args[4];
					const op = script.includes("mv --") ? "rename" : "delete";
					capturedScripts.push({ op, script, args: args.slice(6) });
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
		});

		await client.deleteFile(botId, "/data/workspace/sub/workspace", { recursive: true });
		await client.renameFile(botId, "/data/workspace/sub/workspace", "/data/workspace/moved");
		expect(capturedScripts).toHaveLength(2);

		// Execute both captured POSIX shell scripts against a real temporary /data tree with a symlink parent sub -> <root>.
		const fakeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rt306-"));
		cleanups.push(() => fs.rm(fakeRoot, { recursive: true, force: true }));
		const realFakeRoot = await fs.realpath(fakeRoot);
		await fs.mkdir(path.join(realFakeRoot, "workspace"), { recursive: true });
		await fs.mkdir(path.join(realFakeRoot, ".omp/agent"), { recursive: true });
		await fs.writeFile(path.join(realFakeRoot, "workspace/keep.txt"), "safe");
		await fs.symlink(realFakeRoot, path.join(realFakeRoot, "workspace/sub"));

		for (const item of capturedScripts) {
			// Adapt /data root and BSD realpath flag so the exact container POSIX script executes live on macOS/Linux.
			const adaptedScript = item.script
				.replaceAll("/data", realFakeRoot)
				.replaceAll("realpath -e --", "realpath --");
			const adaptedArgs = item.args.map(arg => arg.replaceAll("/data", realFakeRoot));
			const proc = Bun.spawnSync(["sh", "-c", adaptedScript, "sh", ...adaptedArgs], {
				stdout: "pipe",
				stderr: "pipe",
			});
			expect(proc.exitCode).toBe(4);
			expect(new TextDecoder().decode(proc.stderr)).toMatch(/symlink|protected root/i);
			// Also verify post-realpath protected-root guard covers all 5 protected roots.
			expect(item.script).toContain("/data|/data/workspace|/data/.omp|/data/.omp/agent|/data/.omp/agent/sessions");
		}
		expect(await fs.readFile(path.join(realFakeRoot, "workspace/keep.txt"), "utf8")).toBe("safe");
	});

	test("Wave-4 hardening: P4-01 no secret values in docker exec argv, P4-02 unique per-exec overlay/prompt with exit cleanup, P4-03 log rotation & #94 pids-limit/host-gateway", async () => {
		// 1) P4-03 & #94 §4: buildContainerRunArgs enforces log rotation, profile-scoped pids-limit, and conditional host-gateway.
		const headlessArgs = buildContainerRunArgs({
			name: "omp-bot-11111111-1111-4111-8111-111111111111",
			network: "omp-bot",
			profile: "headless",
			image: "ghcr.io/nornzach/omp-bot-headless:latest",
			cpus: "1",
			memory: "1024m",
			volume: "omp-bot-vol",
			dnsRunArgs: [],
			proxyRunArgs: [],
			useAuthGateway: false,
			localSupervisorSeed: false,
			mountSeedIntoBot: false,
		});
		expect(headlessArgs).toContain("--log-opt");
		expect(headlessArgs).toContain("max-size=20m");
		expect(headlessArgs).toContain("max-file=3");
		expect(headlessArgs[headlessArgs.indexOf("--pids-limit") + 1]).toBe("512");
		// Unconditionally registered so later `.env` proxy additions via `startExec` resolve on Linux (#148 Finding #1).
		expect(headlessArgs).toContain("--add-host=host.docker.internal:host-gateway");

		const desktopWithGatewayArgs = buildContainerRunArgs({
			name: "omp-bot-22222222-2222-4222-8222-222222222222",
			network: "omp-bot",
			profile: "desktop",
			image: "ghcr.io/nornzach/omp-bot-desktop:latest",
			cpus: "2",
			memory: "4096m",
			volume: "omp-bot-vol2",
			dnsRunArgs: [],
			proxyRunArgs: ["-e", "HTTPS_PROXY=http://host.docker.internal:7890"],
			useAuthGateway: false,
			localSupervisorSeed: false,
			mountSeedIntoBot: false,
		});
		expect(desktopWithGatewayArgs[desktopWithGatewayArgs.indexOf("--pids-limit") + 1]).toBe("2048");
		expect(desktopWithGatewayArgs).toContain("--add-host=host.docker.internal:host-gateway");

		// 2) P4-01 & P4-02: startExec passes -e KEY (never KEY=SECRET) + passes value in env, uses unique per-exec overlay/prompt paths, and unlinks them on exit.
		const botId = "44014401-4401-4401-8401-440144014401";
		const capturedSpawns: Array<{ args: string[]; env?: Record<string, string> }> = [];
		const rmCalls: string[][] = [];
		const writtenPaths: string[] = [];
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async args => {
				if (args[2] === "rm" && args[3] === "-f") {
					rmCalls.push(args);
				} else if (args[3] === "sh" && args[4] === "-c" && typeof args[7] === "string") {
					writtenPaths.push(args[7]);
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			spawnExec: (_container, args, env) => {
				capturedSpawns.push({ args, env });
				return Bun.spawn([process.execPath, "-e", 'console.log(JSON.stringify({ type: "ready" }));'], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
			},
		});

		const secretVal = "sk-vault-super-secret-value-9999";
		const runExec = async (instructions: string) => {
			const done = Promise.withResolvers<void>();
			await client.connectExec(
				{ ...makeBot(botId), instructions },
				"",
				() => {},
				() => done.resolve(),
				{ CORP_API_KEY: secretVal },
			);
			await done.promise;
		};

		await Promise.all([runExec("Session A privileged prompt"), runExec("Session B quarantined prompt")]);

		expect(capturedSpawns).toHaveLength(2);
		for (const spawn of capturedSpawns) {
			const joined = spawn.args.join(" ");
			expect(joined).not.toContain(secretVal);
			expect(spawn.args).toContain("-e");
			expect(spawn.args).toContain("CORP_API_KEY");
			expect(spawn.env?.CORP_API_KEY).toBe(secretVal);
		}
		// Distinct overlay and prompt paths per concurrent exec session
		const cfg0 = capturedSpawns[0]?.args[capturedSpawns[0].args.indexOf("--config") + 1];
		const cfg1 = capturedSpawns[1]?.args[capturedSpawns[1].args.indexOf("--config") + 1];
		const prm0 = capturedSpawns[0]?.args[capturedSpawns[0].args.indexOf("--append-system-prompt") + 1];
		const prm1 = capturedSpawns[1]?.args[capturedSpawns[1].args.indexOf("--append-system-prompt") + 1];
		expect(cfg0).toMatch(/^\/tmp\/omp-bot-overlay-[0-9a-f-]+\.yml$/);
		expect(cfg1).toMatch(/^\/tmp\/omp-bot-overlay-[0-9a-f-]+\.yml$/);
		expect(cfg0).not.toBe(cfg1);
		expect(prm0).toMatch(/^\/tmp\/omp-bot-prompt-[0-9a-f-]+\.md$/);
		expect(prm1).toMatch(/^\/tmp\/omp-bot-prompt-[0-9a-f-]+\.md$/);
		expect(prm0).not.toBe(prm1);
		expect(writtenPaths.length).toBeGreaterThanOrEqual(4);
		// Exit cleanup removed both temp files for both sessions
		const allRemoved = rmCalls.flat();
		expect(allRemoved).toContain(cfg0!);
		expect(allRemoved).toContain(cfg1!);
		expect(allRemoved).toContain(prm0!);
		expect(allRemoved).toContain(prm1!);
	});

	test("GET /containers/:id/file rejects intermediate directory symlinks under /data (RT4-05a)", async () => {
		const botId = "450a450a-450a-450a-850a-450a450a450a";
		let capturedReadScript = "";
		let capturedArg = "";
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDockerBytes: async args => {
				if (args[2] === "sh" && args[3] === "-c" && typeof args[4] === "string") {
					capturedReadScript = args[4];
					capturedArg = args[6] ?? "";
				}
				return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
			},
		});

		await client.readFile(botId, "/data/workspace/export/auth.json");
		expect(capturedReadScript).toContain('[ -L "$cur" ]');
		expect(capturedArg).toBe("/data/workspace/export/auth.json");

		// Execute the exact POSIX readScript against a real temporary /data tree where workspace/export -> .omp/agent
		const fakeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rt405a-"));
		cleanups.push(() => fs.rm(fakeRoot, { recursive: true, force: true }));
		const realFakeRoot = await fs.realpath(fakeRoot);
		await fs.mkdir(path.join(realFakeRoot, "workspace"), { recursive: true });
		await fs.mkdir(path.join(realFakeRoot, ".omp/agent"), { recursive: true });
		await fs.writeFile(path.join(realFakeRoot, ".omp/agent/auth.json"), '{"token":"secret"}');
		await fs.writeFile(path.join(realFakeRoot, "workspace/ok.txt"), "hello-ok");
		await fs.symlink(path.join(realFakeRoot, ".omp/agent"), path.join(realFakeRoot, "workspace/export"));

		const adaptedScript = capturedReadScript
			.replaceAll("/data", realFakeRoot)
			.replaceAll("realpath -e --", "realpath --")
			.replaceAll('stat -c %s "$target"', 'wc -c < "$target"');

		// 1) Symlink intermediate directory -> blocked with exit 4 and zero leaked stdout!
		const blocked = Bun.spawnSync(
			["sh", "-c", adaptedScript, "sh", path.join(realFakeRoot, "workspace/export/auth.json")],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(blocked.exitCode).toBe(4);
		expect(new TextDecoder().decode(blocked.stdout)).toBe("");
		expect(new TextDecoder().decode(blocked.stderr)).toContain("symlink");

		// 2) Legitimate regular file inside workspace still reads cleanly!
		const allowed = Bun.spawnSync(["sh", "-c", adaptedScript, "sh", path.join(realFakeRoot, "workspace/ok.txt")], {
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(allowed.exitCode).toBe(0);
		expect(new TextDecoder().decode(allowed.stdout)).toBe("hello-ok");
	});

	test("Wave-4.5: strips socks5:// proxies, rewrites loopback proxies to host.docker.internal with host-gateway, and passes current proxy env on execOmp via -e KEY", async () => {
		// 1) buildContainerProxyEnvArgs + resolveContainerProxyEnvMap strip socks*:// and rewrite loopback to host.docker.internal
		const proxyArgs = buildContainerProxyEnvArgs({
			HTTP_PROXY: "http://user:s3cr3t@127.0.0.1:7890",
			HTTPS_PROXY: "http://localhost:7891",
			PI_PROXY: "http://[::1]:7892",
			ALL_PROXY: "socks5://127.0.0.1:1080",
			all_proxy: "socks5h://127.0.0.1:1080",
			http_proxy: "socks4://127.0.0.1:1080",
			NO_PROXY: "corp.internal",
		});
		expect(proxyArgs).toContain("HTTP_PROXY=http://user:s3cr3t@host.docker.internal:7890");
		expect(proxyArgs).toContain("HTTPS_PROXY=http://host.docker.internal:7891");
		expect(proxyArgs).toContain("PI_PROXY=http://host.docker.internal:7892");
		expect(proxyArgs.join(" ")).not.toContain("socks5");
		expect(proxyArgs.join(" ")).not.toContain("socks4");
		expect(proxyArgs.join(" ")).not.toContain("ALL_PROXY=");
		expect(proxyArgs.join(" ")).not.toContain("all_proxy=");

		// 2) buildContainerRunArgs auto-adds --add-host=host.docker.internal:host-gateway for rewritten proxy OR authGatewayUrl
		const runArgsFromProxy = buildContainerRunArgs({
			name: "omp-bot-45454545-4545-4454-8454-454545454545",
			network: "omp-bot",
			profile: "headless",
			image: "ghcr.io/nornzach/omp-bot-headless:latest",
			cpus: "1",
			memory: "1024m",
			volume: "omp-bot-vol-45",
			dnsRunArgs: [],
			proxyRunArgs: proxyArgs,
			useAuthGateway: false,
			localSupervisorSeed: false,
			mountSeedIntoBot: false,
		});
		expect(runArgsFromProxy).toContain("--add-host=host.docker.internal:host-gateway");

		const runArgsFromGatewayUrl = buildContainerRunArgs({
			name: "omp-bot-45454545-4545-4454-8454-454545454546",
			network: "omp-bot",
			profile: "headless",
			image: "ghcr.io/nornzach/omp-bot-headless:latest",
			cpus: "1",
			memory: "1024m",
			volume: "omp-bot-vol-46",
			dnsRunArgs: [],
			proxyRunArgs: [],
			useAuthGateway: false,
			authGatewayUrl: "http://host.docker.internal:8090",
			localSupervisorSeed: false,
			mountSeedIntoBot: false,
		});
		expect(runArgsFromGatewayUrl).toContain("--add-host=host.docker.internal:host-gateway");

		// 3) resolveContainerProxyEnvMap({ includeEmptyCleared: true }) clears stripped/unset proxy keys
		const clearedMap = resolveContainerProxyEnvMap(
			{ HTTPS_PROXY: "http://127.0.0.1:7890", ALL_PROXY: "socks5://127.0.0.1:1080" },
			{ includeEmptyCleared: true },
		);
		expect(clearedMap.HTTPS_PROXY).toBe("http://host.docker.internal:7890");
		expect(clearedMap.ALL_PROXY).toBe("");
		expect(clearedMap.HTTP_PROXY).toBe("");

		// 4) Live execOmp passes rewritten proxy env via `-e KEY` + spawnEnv (zero proxy credentials in argv)
		const prevHttps = process.env.HTTPS_PROXY;
		const prevAll = process.env.ALL_PROXY;
		const prevPi = process.env.PI_PROXY;
		const proxySecret = "proxy-pass-w45-secret";
		process.env.HTTPS_PROXY = `http://alice:${proxySecret}@127.0.0.1:7890`;
		process.env.ALL_PROXY = "socks5://127.0.0.1:1080";
		process.env.PI_PROXY = "http://localhost:7895";
		cleanups.push(() => {
			if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
			else process.env.HTTPS_PROXY = prevHttps;
			if (prevAll === undefined) delete process.env.ALL_PROXY;
			else process.env.ALL_PROXY = prevAll;
			if (prevPi === undefined) delete process.env.PI_PROXY;
			else process.env.PI_PROXY = prevPi;
		});

		const botId = "45454545-4545-4454-8454-454545454547";
		let capturedArgs: string[] = [];
		let capturedEnv: Record<string, string> | undefined;
		const { client } = startTestSupervisor({
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			spawnExec: (_container, args, env) => {
				capturedArgs = args;
				capturedEnv = env;
				return Bun.spawn([process.execPath, "-e", 'console.log(JSON.stringify({ type: "ready" }));'], {
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
				});
			},
		});

		const done = Promise.withResolvers<void>();
		await client.connectExec(
			makeBot(botId),
			"",
			() => {},
			() => done.resolve(),
		);
		await done.promise;

		expect(capturedArgs.join(" ")).not.toContain(proxySecret);
		expect(capturedArgs.join(" ")).not.toContain("socks5");
		expect(capturedArgs).toContain("HTTPS_PROXY");
		expect(capturedArgs).toContain("ALL_PROXY");
		expect(capturedArgs).toContain("PI_PROXY");
		expect(capturedArgs).toContain("NO_PROXY");
		expect(capturedEnv?.HTTPS_PROXY).toBe(`http://alice:${proxySecret}@host.docker.internal:7890`);
		expect(capturedEnv?.PI_PROXY).toBe("http://host.docker.internal:7895");
		expect(capturedEnv?.ALL_PROXY).toBe("");
		expect(capturedEnv?.NO_PROXY).toContain("omp-bot-host-supervisor");
		expect(capturedEnv?.NO_PROXY).toContain("host.docker.internal");
		expect(capturedEnv?.NO_PROXY).toContain("127.0.0.0/8");
		expect(capturedEnv?.NO_PROXY).toContain("169.254.0.0/16");
		expect(capturedEnv?.NO_PROXY).toContain("metadata.google.internal");
	});

	test("UX-A02: applyAgentSeed unlinks legacy models.yaml on both host seed dir and bot containers so deleted providers never resurrect", async () => {
		const botId = "a02a02a0-2a02-4a02-8a02-a02a02a02a02";
		const hostSeedDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-docker-uxa02-"));
		cleanups.push(() => fs.rm(hostSeedDir, { recursive: true, force: true }));
		const legacyYaml = [
			"providers:",
			"  deleted-bad:",
			"    baseUrl: https://bad.example/v1",
			"  keep-remote:",
			"    baseUrl: https://keep.example/v1",
			"",
		].join("\n");
		await fs.writeFile(path.join(hostSeedDir, "models.yaml"), legacyYaml);

		const containerFiles = new Map<string, Uint8Array>();
		const enc = new TextEncoder();
		const dec = new TextDecoder();
		containerFiles.set("/data/.omp/agent/models.yaml", enc.encode(legacyYaml));

		const { client } = startTestSupervisor({
			seedDir: hostSeedDir,
			inspectContainer: async () => ({ exists: true, attached: true, state: "running" }),
			runDocker: async args => {
				if (args[2] === "cat" && args[3] === "--" && args[4]) {
					const bytes = containerFiles.get(args[4]);
					if (!bytes) return { stdout: "", stderr: "ENOENT", exitCode: 1 };
					return { stdout: dec.decode(bytes), stderr: "", exitCode: 0 };
				}
				if (args[2] === "rm" && args[3] === "-f" && args[4] === "--" && args[5]) {
					containerFiles.delete(args[5]);
					return { stdout: "", stderr: "", exitCode: 0 };
				}
				return { stdout: "", stderr: "", exitCode: 0 };
			},
			runDockerBytes: async (args, stdin) => {
				if (args[3] === "sh" && args[4] === "-c" && stdin && args[7]) {
					containerFiles.set(args[7], new Uint8Array(stdin));
				}
				return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
			},
		});

		const seedB64 = buildTarGzBase64([
			{ name: "models.yml", content: "providers:\n  seed-ok:\n    baseUrl: https://seed-ok.example/v1\n" },
		]);

		// Sync 1 removes `deleted-bad` and unlinks legacy `models.yaml` on both host seed dir and container.
		await client.applyAgentSeed(seedB64, [botId], { preferSeed: true, removedProviders: ["deleted-bad"] });
		const hostAfter1 = await fs.readFile(path.join(hostSeedDir, "models.yml"), "utf8");
		expect(hostAfter1).toContain("keep-remote");
		expect(hostAfter1).toContain("seed-ok");
		expect(hostAfter1).not.toContain("deleted-bad");
		await expect(fs.stat(path.join(hostSeedDir, "models.yaml"))).rejects.toThrow();

		const containerAfter1 = dec.decode(containerFiles.get("/data/.omp/agent/models.yml")!);
		expect(containerAfter1).toContain("keep-remote");
		expect(containerAfter1).toContain("seed-ok");
		expect(containerAfter1).not.toContain("deleted-bad");
		expect(containerFiles.has("/data/.omp/agent/models.yaml")).toBe(false);

		// Sync 2 with empty removedProviders must NEVER resurrect `deleted-bad` on host or container.
		await client.applyAgentSeed(seedB64, [botId], { preferSeed: true, removedProviders: [] });
		const hostAfter2 = await fs.readFile(path.join(hostSeedDir, "models.yml"), "utf8");
		const containerAfter2 = dec.decode(containerFiles.get("/data/.omp/agent/models.yml")!);
		expect(hostAfter2).not.toContain("deleted-bad");
		expect(containerAfter2).not.toContain("deleted-bad");
		expect(hostAfter2).toContain("keep-remote");
		expect(containerAfter2).toContain("keep-remote");
	});
});
