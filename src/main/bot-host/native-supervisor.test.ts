import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	NativeHostSupervisor,
	resolveDefaultOmpBin,
	rewriteVirtualPathsInShellScript,
	sanitizeNativeProxyEnv,
	validateNativeWorkDir,
} from "./native-supervisor";
import type { BotProfile } from "./protocol";
import { buildSafeTarGz } from "./safe-tar";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

function makeBot(id: string, overrides: Partial<BotProfile> = {}): BotProfile {
	return {
		id,
		name: "Native Bot",
		role: "Engineer",
		avatar: "🤖",
		instructions: "",
		model: "",
		engine: "omp",
		status: "ready",
		createdAt: Date.now(),
		updatedAt: Date.now(),
		...overrides,
	};
}

function packSeedBase64(files: Array<{ path: string; content: string }>): string {
	const enc = new TextEncoder();
	const gz = buildSafeTarGz(
		files.map(file => ({
			path: file.path,
			kind: "file" as const,
			mode: 0o600,
			content: enc.encode(file.content),
		})),
	);
	return Buffer.from(gz).toString("base64");
}

describe("NativeHostSupervisor", () => {
	test("applyAgentSeed merges existing models.yaml and threads preferSeed through mcp.json, config.yml, and skills (P1-31)", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-seed-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const dataDir = path.join(root, "data");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(path.join(agentDir, "skills/ops"), { recursive: true });
		await fs.writeFile(
			path.join(agentDir, "models.yaml"),
			"providers:\n  native-yaml:\n    baseUrl: https://native-yaml.local/v1\n",
		);
		await fs.writeFile(path.join(agentDir, "config.yml"), "theme: native-existing\n");
		await fs.writeFile(
			path.join(agentDir, "mcp.json"),
			JSON.stringify({ mcpServers: { s1: { url: "https://existing.mcp/sse" } } }),
		);
		await fs.writeFile(path.join(agentDir, "skills/ops/SKILL.md"), "existing-skill");

		const supervisor = new NativeHostSupervisor({ dataDir, agentDir });
		const seedB64 = packSeedBase64([
			{ path: "models.yml", content: "providers:\n  seed-prov:\n    baseUrl: https://seed.local/v1\n" },
			{ path: "config.yml", content: "theme: seed-override\n" },
			{
				path: "mcp.json",
				content: JSON.stringify({ mcpServers: { s1: { url: "https://seed.mcp/sse" } } }),
			},
			{ path: "skills/ops/SKILL.md", content: "seed-skill" },
		]);

		// preferSeed: false preserves existing config/mcp/skills while merging existing models.yaml + seed models.yml
		await supervisor.applyAgentSeed(seedB64, [], { preferSeed: false });
		const mergedModels = await fs.readFile(path.join(agentDir, "models.yml"), "utf8");
		expect(mergedModels).toContain("native-yaml");
		expect(mergedModels).toContain("seed-prov");
		expect(await fs.readFile(path.join(agentDir, "config.yml"), "utf8")).toBe("theme: native-existing\n");
		expect(await fs.readFile(path.join(agentDir, "mcp.json"), "utf8")).toContain("existing.mcp");
		expect(await fs.readFile(path.join(agentDir, "skills/ops/SKILL.md"), "utf8")).toBe("existing-skill");

		// preferSeed: true overrides config/mcp/skills
		await supervisor.applyAgentSeed(seedB64, [], { preferSeed: true });
		expect(await fs.readFile(path.join(agentDir, "config.yml"), "utf8")).toBe("theme: seed-override\n");
		expect(await fs.readFile(path.join(agentDir, "mcp.json"), "utf8")).toContain("seed.mcp");
		expect(await fs.readFile(path.join(agentDir, "skills/ops/SKILL.md"), "utf8")).toBe("seed-skill");
	});

	test("connectExec writes real crossInstance flag, omits --model default, and dispose() kills active detached processes (P1-33 / P1-76 / P1-77)", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-exec-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const dataDir = path.join(root, "data");
		const agentDir = path.join(root, "agent");
		const fakeBin = path.join(root, "fake-omp.sh");
		const argvLog = path.join(root, "argv.log");
		const pidFile = path.join(root, "child.pid");

		await fs.writeFile(
			fakeBin,
			`#!/bin/sh
echo "$$" > ${JSON.stringify(pidFile)}
printf '%s\\n' "$@" > ${JSON.stringify(argvLog)}
echo '{"type":"ready"}'
echo '{"type":"response","id":"bot-negotiate","command":"negotiate_protocol","success":true,"data":{"protocolVersion":2}}'
sleep 30
`,
			{ mode: 0o755 },
		);

		const supervisor = new NativeHostSupervisor({ dataDir, agentDir, ompBin: fakeBin });
		cleanups.push(() => supervisor.dispose());

		const botId = "23232323-2323-4232-8232-232323232323";
		const readySeen = Promise.withResolvers<void>();
		await supervisor.connectExec(
			makeBot(botId, { model: "default", crossInstance: true }),
			"",
			frame => {
				if (frame && typeof frame === "object" && (frame as { type?: unknown }).type === "ready") {
					readySeen.resolve();
				}
			},
			() => {},
		);
		await readySeen.promise;

		const spawnedArgs = (await fs.readFile(argvLog, "utf8")).trim().split("\n");
		expect(spawnedArgs).not.toContain("--model");
		const cfgIdx = spawnedArgs.indexOf("--config");
		expect(cfgIdx).toBeGreaterThanOrEqual(0);
		const overlayPath = spawnedArgs[cfgIdx + 1]!;
		expect(path.basename(overlayPath)).toMatch(/^overlay-[0-9a-f-]+\.yml$/);
		const overlayYml = await fs.readFile(overlayPath, "utf8");
		expect(overlayYml).toContain("crossInstance: true");

		const childPid = Number((await fs.readFile(pidFile, "utf8")).trim());
		expect(childPid).toBeGreaterThan(0);

		// dispose() terminates the detached process group cleanly and unlinks per-exec overlay/prompt files (P4-02)
		await supervisor.dispose();
		let alive = true;
		try {
			process.kill(childPid, 0);
		} catch {
			alive = false;
		}
		expect(alive).toBe(false);
		await Bun.sleep(40);
		await expect(fs.stat(overlayPath)).rejects.toThrow();
	});

	test("Windows path helpers: cmd quoting, drive/system dir validation, and omp.exe lookup (W2-12)", async () => {
		// 1) rewriteVirtualPathsInShellScript in cmd mode uses double-quotes for paths with spaces (never POSIX single quotes).
		const cmdRewritten = rewriteVirtualPathsInShellScript(
			"dir /data/workspace/sub && type /data/.omp/agent/sessions/s1.json",
			{
				workspaceDir: "C:\\Users\\Alice Smith\\workspace",
				agentDir: "C:\\Users\\Alice Smith\\.omp\\agent",
				sessionDir: "C:\\Users\\Alice Smith\\sessions",
			},
			{ shell: "cmd" },
		);
		expect(cmdRewritten.rewroteSessions).toBe(true);
		expect(cmdRewritten.script).not.toContain("'");
		expect(cmdRewritten.script).toContain('"C:\\Users\\Alice Smith\\workspace"');
		expect(cmdRewritten.script).toContain('"C:\\Users\\Alice Smith\\sessions"');

		// 2) validateNativeWorkDir rejects Windows drive roots, UNC roots, Windows system directories,
		//    dotdot traversal into forbidden dirs/roots, and extended-length device prefixes (W2-12 / RT-08).
		expect(validateNativeWorkDir("C:\\", "win32")).toBeNull();
		expect(validateNativeWorkDir("D:/", "win32")).toBeNull();
		expect(validateNativeWorkDir("\\\\server\\share", "win32")).toBeNull();
		expect(validateNativeWorkDir("C:\\Windows\\System32", "win32")).toBeNull();
		expect(validateNativeWorkDir("C:/Program Files/MyApp", "win32")).toBeNull();
		expect(validateNativeWorkDir("C:\\ProgramData\\Secrets", "win32")).toBeNull();
		expect(validateNativeWorkDir("C:\\Projects\\..\\Windows\\System32", "win32")).toBeNull();
		expect(validateNativeWorkDir("C:\\Projects\\..\\Program Files\\App", "win32")).toBeNull();
		expect(validateNativeWorkDir("C:\\Projects\\..", "win32")).toBeNull();
		expect(validateNativeWorkDir("\\\\server\\share\\sub\\..", "win32")).toBeNull();
		expect(validateNativeWorkDir("\\\\?\\C:\\Windows\\System32", "win32")).toBeNull();
		expect(validateNativeWorkDir("\\\\.\\C:\\Projects\\MyBotRepo", "win32")).toBeNull();
		expect(validateNativeWorkDir("C:\\Projects\\sub\\..\\MyBotRepo", "win32")).toBe("C:\\Projects\\MyBotRepo");
		expect(validateNativeWorkDir("C:\\Projects\\MyBotRepo", "win32")).toBe("C:\\Projects\\MyBotRepo");

		// 3) resolveDefaultOmpBin locates <hostDir>/bin/omp.exe on Windows.
		const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-win-bin-"));
		cleanups.push(() => fs.rm(hostDir, { recursive: true, force: true }));
		const binDir = path.join(hostDir, "bin");
		const dataDir = path.join(hostDir, "data");
		await fs.mkdir(binDir, { recursive: true });
		await fs.mkdir(dataDir, { recursive: true });
		const exePath = path.join(binDir, "omp.exe");
		await fs.writeFile(exePath, "MZ-stub");

		const prevBin = process.env.OMP_BOT_BIN;
		const prevHostDir = process.env.OMP_BOT_HOST_DIR;
		delete process.env.OMP_BOT_BIN;
		delete process.env.OMP_BOT_HOST_DIR;
		cleanups.push(() => {
			if (prevBin !== undefined) process.env.OMP_BOT_BIN = prevBin;
			if (prevHostDir !== undefined) process.env.OMP_BOT_HOST_DIR = prevHostDir;
		});

		expect(resolveDefaultOmpBin(undefined, dataDir, "win32")).toBe(exePath);
	});

	test("File CRUD: mkdir, renameFile, deleteFile enforce root protection, non-empty checks, and symlink guards (F-30)", async () => {
		const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-f30-"));
		cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }));

		const supervisor = new NativeHostSupervisor({ dataDir, ompBin: "/bin/echo" });
		cleanups.push(() => supervisor.dispose());
		const botId = "f3030303-3030-4303-8303-303030303030";
		await supervisor.createContainer(makeBot(botId));

		// 1) mkdir creates nested directories inside /data/workspace
		await supervisor.mkdir(botId, "/data/workspace/notes/sub");
		await supervisor.writeFile(botId, "/data/workspace/notes/sub/todo.txt", new TextEncoder().encode("ship wave 3"));

		// 2) renameFile moves file cleanly and creates destination parent if needed
		await supervisor.renameFile(botId, "/data/workspace/notes/sub/todo.txt", "/data/workspace/notes/renamed.txt");
		const renamedBytes = await supervisor.readFile(botId, "/data/workspace/notes/renamed.txt");
		expect(new TextDecoder().decode(renamedBytes)).toBe("ship wave 3");

		// 3) deleteFile on non-empty directory without recursive throws; with recursive succeeds
		let nonRecursiveErr: unknown = null;
		try {
			await supervisor.deleteFile(botId, "/data/workspace/notes", { recursive: false });
		} catch (err) {
			nonRecursiveErr = err;
		}
		expect(nonRecursiveErr).toBeInstanceOf(Error);

		await supervisor.deleteFile(botId, "/data/workspace/notes", { recursive: true });
		const remaining = await supervisor.listFiles(botId, "/data/workspace");
		expect(remaining.some(e => e.name === "notes")).toBe(false);

		// 4) Protected roots cannot be deleted or renamed
		await expect(supervisor.deleteFile(botId, "/data/workspace", { recursive: true })).rejects.toThrow();
		await expect(supervisor.deleteFile(botId, "/data", { recursive: true })).rejects.toThrow();
		await expect(supervisor.renameFile(botId, "/data/workspace", "/data/workspace2")).rejects.toThrow();

		// 5) Symlink escaping outside workspace is rejected on delete/rename
		const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-outside-"));
		cleanups.push(() => fs.rm(outsideDir, { recursive: true, force: true }));
		const outsideFile = path.join(outsideDir, "secret.txt");
		await fs.writeFile(outsideFile, "do-not-delete");
		const wsDir = supervisor.workspaceDirFor(botId);
		await fs.symlink(outsideDir, path.join(wsDir, "escape-link"));
		await expect(supervisor.deleteFile(botId, "/data/workspace/escape-link/secret.txt")).rejects.toThrow();
		expect(await fs.readFile(outsideFile, "utf8")).toBe("do-not-delete");
	});

	test("Interactive native PTY openTerminal supports write, resize, pause/resume, exit, and dispose cleanup (F-29)", async () => {
		const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-f29-"));
		cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }));

		const supervisor = new NativeHostSupervisor({ dataDir, ompBin: "/bin/echo" });
		cleanups.push(() => supervisor.dispose());
		const botId = "f2929292-2929-4292-8292-292929292929";
		await supervisor.createContainer(makeBot(botId));

		let output = "";
		const sawMarker = Promise.withResolvers<void>();
		const exited = Promise.withResolvers<number>();

		const session = await supervisor.openTerminal(
			botId,
			{ cols: 80, rows: 24, shell: "/bin/sh" },
			{
				onOutput: data => {
					output += data;
					if (output.includes("F29_NATIVE_PTY_OK")) {
						sawMarker.resolve();
					}
				},
				onExit: code => {
					exited.resolve(code);
				},
			},
		);

		// Exercise resize + pause/resume + interactive command + clean exit
		session.resize(100, 30);
		session.pause();
		session.write("echo F29_NATIVE_PTY_OK\n");
		await Bun.sleep(40);
		const pausedLen = output.length;
		session.resume();
		await sawMarker.promise;
		expect(output.length).toBeGreaterThanOrEqual(pausedLen);
		expect(output).toContain("F29_NATIVE_PTY_OK");

		session.write("exit 0\n");
		const exitCode = await exited.promise;
		expect(exitCode).toBe(0);

		// Verify a second open PTY is automatically terminated on supervisor.dispose()
		const exitedOnDispose = Promise.withResolvers<number>();
		await supervisor.openTerminal(
			botId,
			{ cols: 80, rows: 24, shell: "/bin/sh" },
			{
				onOutput: () => {},
				onExit: code => exitedOnDispose.resolve(code),
			},
		);
		await supervisor.dispose();
		const disposedCode = await Promise.race([exitedOnDispose.promise, Bun.sleep(3_000).then(() => -999)]);
		expect(disposedCode).not.toBe(-999);
	});

	test("connectExec uses unique per-exec overlay/prompt files and sweeps stale crashed files on first launch (P4-02)", async () => {
		const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-p402-"));
		cleanups.push(() => fs.rm(dataDir, { recursive: true, force: true }));
		const fakeBin = path.join(dataDir, "fake-omp.sh");
		const logFile = path.join(dataDir, "launches.log");
		await fs.writeFile(
			fakeBin,
			["#!/bin/sh", `echo "$@" >> "${logFile}"`, 'printf \'{"type":"ready"}\\n\'', "sleep 10"].join("\n"),
			{ mode: 0o755 },
		);

		const botId = "42424242-4242-4242-8242-424242424242";
		const runtimeDir = path.join(dataDir, "runtime", botId);
		await fs.mkdir(runtimeDir, { recursive: true });
		const staleOverlay = path.join(runtimeDir, "overlay-deadbeef-dead-4ead-8ead-deadbeefdead.yml");
		const stalePrompt = path.join(runtimeDir, "prompt-deadbeef-dead-4ead-8ead-deadbeefdead.md");
		await fs.writeFile(staleOverlay, "stale: true\n");
		await fs.writeFile(stalePrompt, "stale prompt");

		const supervisor = new NativeHostSupervisor({ dataDir, ompBin: fakeBin });
		cleanups.push(() => supervisor.dispose());

		const s1 = await supervisor.connectExec(
			makeBot(botId, { instructions: "Primary privileged prompt", computerEnabled: true }),
			"",
			() => {},
			() => {},
		);
		const s2 = await supervisor.connectExec(
			makeBot(botId, { instructions: "Quarantined prompt", computerEnabled: false }),
			"",
			() => {},
			() => {},
		);
		await Bun.sleep(60);

		// Stale crash leftovers were swept on first launch
		await expect(fs.stat(staleOverlay)).rejects.toThrow();
		await expect(fs.stat(stalePrompt)).rejects.toThrow();

		// Both concurrent sessions received distinct overlay & prompt files with independent contents
		const liveFiles = (await fs.readdir(runtimeDir)).sort();
		const overlays = liveFiles.filter(f => f.startsWith("overlay-"));
		const prompts = liveFiles.filter(f => f.startsWith("prompt-"));
		expect(overlays).toHaveLength(2);
		expect(prompts).toHaveLength(2);
		const promptContents = await Promise.all(prompts.map(f => fs.readFile(path.join(runtimeDir, f), "utf8")));
		expect(promptContents.sort()).toEqual(["Primary privileged prompt", "Quarantined prompt"]);

		s1.close();
		s2.close();
		await supervisor.dispose();
	});

	test("Wave-4.5: strips unsupported socks*:// proxy vars while preserving HTTP/HTTPS proxies when spawning native omp", async () => {
		const sanitized = sanitizeNativeProxyEnv({
			HTTP_PROXY: "http://127.0.0.1:7890",
			HTTPS_PROXY: "https://proxy.example:8443",
			ALL_PROXY: "socks5://127.0.0.1:1080",
			all_proxy: "socks5h://127.0.0.1:1080",
			PI_PROXY: "http://127.0.0.1:7891",
			http_proxy: "socks4://127.0.0.1:1080",
			NO_PROXY: "localhost,127.0.0.1",
			KEEP_ME: "yes",
		});
		expect(sanitized.HTTP_PROXY).toBe("http://127.0.0.1:7890");
		expect(sanitized.HTTPS_PROXY).toBe("https://proxy.example:8443");
		expect(sanitized.PI_PROXY).toBe("http://127.0.0.1:7891");
		expect(sanitized.NO_PROXY).toBe("localhost,127.0.0.1");
		expect(sanitized.KEEP_ME).toBe("yes");
		expect(sanitized.ALL_PROXY).toBeUndefined();
		expect(sanitized.all_proxy).toBeUndefined();
		expect(sanitized.http_proxy).toBeUndefined();

		// End-to-end live spawn via connectExec verifying actual child process env
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-proxy-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const dataDir = path.join(root, "data");
		const agentDir = path.join(root, "agent");
		const envDumpFile = path.join(root, "child-env.json");
		const fakeBin = path.join(root, "fake-omp-proxy.sh");
		await fs.writeFile(
			fakeBin,
			`#!/bin/sh
printf '{"ALL_PROXY":"%s","HTTPS_PROXY":"%s","PI_PROXY":"%s"}\\n' "\${ALL_PROXY:-}" "\${HTTPS_PROXY:-}" "\${PI_PROXY:-}" > ${JSON.stringify(envDumpFile)}
echo '{"type":"log","level":"info","message":"env-dumped"}'
sleep 30
`,
			{ mode: 0o755 },
		);

		const prevAll = process.env.ALL_PROXY;
		const prevHttps = process.env.HTTPS_PROXY;
		const prevPi = process.env.PI_PROXY;
		process.env.ALL_PROXY = "socks5://127.0.0.1:1080";
		process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
		process.env.PI_PROXY = "http://127.0.0.1:7891";
		cleanups.push(() => {
			if (prevAll === undefined) delete process.env.ALL_PROXY;
			else process.env.ALL_PROXY = prevAll;
			if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
			else process.env.HTTPS_PROXY = prevHttps;
			if (prevPi === undefined) delete process.env.PI_PROXY;
			else process.env.PI_PROXY = prevPi;
		});

		const supervisor = new NativeHostSupervisor({ dataDir, agentDir, ompBin: fakeBin });
		cleanups.push(() => supervisor.dispose());
		const dumpedReady = Promise.withResolvers<void>();
		const session = await supervisor.connectExec(
			makeBot("55555555-5555-4555-8555-555555555555"),
			"",
			frame => {
				if (
					frame &&
					typeof frame === "object" &&
					(frame as { type?: unknown }).type === "log" &&
					(frame as { message?: unknown }).message === "env-dumped"
				) {
					dumpedReady.resolve();
				}
			},
			() => dumpedReady.resolve(),
		);
		await dumpedReady.promise;
		const dumped = JSON.parse(await fs.readFile(envDumpFile, "utf8")) as Record<string, string>;
		expect(dumped.ALL_PROXY).toBe("");
		expect(dumped.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
		expect(dumped.PI_PROXY).toBe("http://127.0.0.1:7891");
		session.close();

		// #148 Finding #6: command() also sanitizes socks5:// from process.env and extra env overrides
		const cmdRes = await supervisor.command(
			"55555555-5555-4555-8555-555555555555",
			["/bin/sh", "-c", 'printf "%s|%s" "$ALL_PROXY" "$HTTPS_PROXY"'],
			{ env: { ALL_PROXY: "socks5h://127.0.0.1:1080" } },
		);
		expect(cmdRes.exitCode).toBe(0);
		expect(cmdRes.stdout).toBe("|http://127.0.0.1:7890");

		await supervisor.dispose();
	});

	test("UX-A02: applyAgentSeed unlinks legacy models.yaml after writing canonical models.yml so deleted providers never resurrect", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-native-uxa02-"));
		cleanups.push(() => fs.rm(root, { recursive: true, force: true }));
		const dataDir = path.join(root, "data");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.writeFile(
			path.join(agentDir, "models.yaml"),
			[
				"providers:",
				"  deleted-bad:",
				"    baseUrl: https://bad.example/v1",
				"  keep-remote:",
				"    baseUrl: https://keep.example/v1",
				"",
			].join("\n"),
		);

		const supervisor = new NativeHostSupervisor({ dataDir, agentDir, ompBin: process.execPath });
		const seedB64 = packSeedBase64([
			{ path: "models.yml", content: "providers:\n  seed-ok:\n    baseUrl: https://seed-ok.example/v1\n" },
		]);

		// Sync 1 removes `deleted-bad` and unlinks legacy `models.yaml`.
		await supervisor.applyAgentSeed(seedB64, [], { preferSeed: true, removedProviders: ["deleted-bad"] });
		const afterSync1 = await fs.readFile(path.join(agentDir, "models.yml"), "utf8");
		expect(afterSync1).toContain("keep-remote");
		expect(afterSync1).toContain("seed-ok");
		expect(afterSync1).not.toContain("deleted-bad");
		await expect(fs.stat(path.join(agentDir, "models.yaml"))).rejects.toThrow();

		// Sync 2 with empty removedProviders must NEVER resurrect `deleted-bad`.
		await supervisor.applyAgentSeed(seedB64, [], { preferSeed: true, removedProviders: [] });
		const afterSync2 = await fs.readFile(path.join(agentDir, "models.yml"), "utf8");
		expect(afterSync2).toContain("keep-remote");
		expect(afterSync2).toContain("seed-ok");
		expect(afterSync2).not.toContain("deleted-bad");
	});
});
