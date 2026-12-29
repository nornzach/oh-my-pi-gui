import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import type { BotProfile } from "./protocol";
import { buildSafeTarGz, parseSafeTarGz } from "./safe-tar";
import {
	ensureContainerImage,
	resolveBotDnsArgs,
	type SupervisorDependencies,
	sanitizeSeedMcpJson,
	startSupervisor,
	validateContainerFilePath,
} from "./supervisor";
import { SupervisorClient } from "./supervisor-client";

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
});
