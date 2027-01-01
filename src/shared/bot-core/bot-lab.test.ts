import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	BotLab,
	findExecutableOnPath,
	nodeSupportsStripTypes,
	parseNodeSupportsStripTypes,
	resolveScriptRunner,
	resolveWindowsBatchSpawn,
} from "./bot-lab";
import { BotSecretVault } from "./secret-vault";

const tmpDirs: string[] = [];
const labsToDispose: BotLab[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tmpDirs.push(dir);
	return dir;
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 6_000, intervalMs = 40): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await new Promise(resolve => setTimeout(resolve, intervalMs));
	}
	throw new Error(`Condition not met within ${timeoutMs}ms.`);
}

afterEach(async () => {
	while (labsToDispose.length > 0) {
		const lab = labsToDispose.pop()!;
		await lab.dispose();
	}
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("BotLab (autonomous script workspace & managed daemon supervisor)", () => {
	it("initializes workspace structure, writes/lists/runs real scripts, injects vault env, and redacts secrets from stdout/stderr", async () => {
		const labDir = await makeTempDir("omp-bot-lab-test-");
		const vaultDir = await makeTempDir("omp-bot-lab-vault-");
		const vault = new BotSecretVault(vaultDir);
		const secretToken = "superSecretLabTokenValue_99887766";
		await vault.setSecret("LAB_API_KEY", secretToken, { description: "Lab test token" });

		const lab = new BotLab(labDir, {
			getVaultEnv: () => vault.getSecretValues(),
			redactOutput: text => vault.redactSecrets(text),
		});
		labsToDispose.push(lab);

		await lab.ensureInitialized();
		const writeRes = await lab.writeScript(
			"scripts/echo-secret.mjs",
			[
				'const key = process.env.LAB_API_KEY ?? "";',
				'console.log("KEY_LEN=" + key.length);',
				'console.log("LEAK_ATTEMPT=" + key);',
				'console.error("STDERR_LEAK=" + key);',
				'console.log("ARG0=" + (process.argv[2] ?? ""));',
			].join("\n"),
			{ description: "Tests vault env injection and redaction" },
		);
		expect(writeRes.relPath).toBe("scripts/echo-secret.mjs");
		expect(writeRes.bytes).toBeGreaterThan(20);

		const items = await lab.listItems();
		expect(items.scripts).toHaveLength(1);
		expect(items.scripts[0]?.description).toBe("Tests vault env injection and redaction");

		const run = await lab.runScript("scripts/echo-secret.mjs", {
			args: ["hello-world"],
			envKeys: ["LAB_API_KEY"],
		});
		expect(run.ok).toBe(true);
		expect(run.exitCode).toBe(0);
		expect(run.stdout).toContain(`KEY_LEN=${secretToken.length}`);
		expect(run.stdout).toContain("ARG0=hello-world");
		// Plaintext secret MUST be redacted to [VAULT:LAB_API_KEY] in both stdout and stderr!
		expect(run.stdout).toContain("LEAK_ATTEMPT=[VAULT:LAB_API_KEY]");
		expect(run.stderr).toContain("STDERR_LEAK=[VAULT:LAB_API_KEY]");
		expect(run.stdout).not.toContain(secretToken);
		expect(run.stderr).not.toContain(secretToken);

		// Enforces bounded script timeout cleanly.
		await lab.writeScript("scripts/slow.mjs", "setTimeout(() => console.log('late'), 10_000);\n");
		const timed = await lab.runScript("scripts/slow.mjs", { timeoutMs: 500 });
		expect(timed.ok).toBe(false);
		expect(timed.timedOut).toBe(true);

		expect(await lab.deleteScript("scripts/slow.mjs")).toBe(true);
		expect(await lab.deleteScript("scripts/slow.mjs")).toBe(false);
	});

	it("starts, streams redacted logs from, restarts, caps, and cleanly stops real long-running services", async () => {
		const labDir = await makeTempDir("omp-bot-lab-svc-");
		const vaultDir = await makeTempDir("omp-bot-lab-svc-vault-");
		const vault = new BotSecretVault(vaultDir);
		const svcSecret = "serviceSecretToken_1234567890";
		await vault.setSecret("SVC_TOKEN", svcSecret);

		const lab = new BotLab(labDir, {
			getVaultEnv: () => vault.getSecretValues(),
			redactOutput: text => vault.redactSecrets(text),
			maxServices: 2,
		});
		labsToDispose.push(lab);

		await lab.writeScript(
			"services/heartbeat.mjs",
			[
				'console.log("BOOT secret=" + (process.env.SVC_TOKEN ?? ""));',
				'setInterval(() => console.log("TICK"), 120);',
			].join("\n"),
			{ description: "Test heartbeat daemon" },
		);

		const status = await lab.startService("heartbeat", "services/heartbeat.mjs", { envKeys: ["SVC_TOKEN"] });
		expect(status.running).toBe(true);
		expect(status.pid).toBeGreaterThan(0);

		await waitForCondition(() => lab.getServiceLogs("heartbeat").some(line => line.includes("BOOT secret=")));
		const logs = lab.getServiceLogs("heartbeat");
		expect(logs.some(line => line.includes("BOOT secret=[VAULT:SVC_TOKEN]"))).toBe(true);
		expect(logs.join("\n")).not.toContain(svcSecret);

		// Enforce maxServices cap (2).
		await lab.startService("heartbeat-2", "services/heartbeat.mjs");
		await expect(lab.startService("heartbeat-3", "services/heartbeat.mjs")).rejects.toThrow(
			/Maximum concurrent BotLab services \(2\)/i,
		);

		// Restart increments restartCount and gets a fresh PID.
		const restarted = await lab.restartService("heartbeat");
		expect(restarted.running).toBe(true);
		expect(restarted.restartCount).toBe(1);

		const stopped = await lab.stopService("heartbeat");
		expect(stopped?.running).toBe(false);
		expect(stopped?.pid).toBeNull();

		// Deleting a script running as heartbeat-2 stops that service cleanly first.
		expect(await lab.deleteScript("services/heartbeat.mjs")).toBe(true);
		expect(lab.getServiceStatus("heartbeat-2")).toBeNull();
	});

	it("auto-restarts crashing services with backoff and halts after 3 crashes inside the crash window", async () => {
		const labDir = await makeTempDir("omp-bot-lab-crash-");
		const lab = new BotLab(labDir, {
			restartBackoffMs: [40, 80, 120],
			crashWindowMs: 10_000,
			maxCrashesInWindow: 3,
		});
		labsToDispose.push(lab);

		await lab.writeScript("services/crasher.mjs", ['console.error("fatal boom");', "process.exit(42);"].join("\n"));

		await lab.startService("crasher", "services/crasher.mjs");
		await waitForCondition(() => {
			const st = lab.getServiceStatus("crasher");
			return Boolean(st && !st.running && st.lastError?.includes("Stopped after 3 crashes"));
		});

		const finalStatus = lab.getServiceStatus("crasher");
		expect(finalStatus?.running).toBe(false);
		expect(finalStatus?.restartCount).toBe(2);
		expect(finalStatus?.lastExitCode).toBe(42);
		expect(finalStatus?.lastError).toContain("Stopped after 3 crashes");
		expect(finalStatus?.lastError).toContain("fatal boom");
	});

	it("captures redacted crash stderr synchronously even when secrets are printed right before exit", async () => {
		const labDir = await makeTempDir("omp-bot-lab-crash-secret-");
		const vaultDir = await makeTempDir("omp-bot-lab-crash-vault-");
		const vault = new BotSecretVault(vaultDir);
		const opaqueSecret = "opaqueCrashVaultSecret_77889900";
		await vault.setSecret("CRASH_TOKEN", opaqueSecret);

		const lab = new BotLab(labDir, {
			getVaultEnv: () => vault.getSecretValues(),
			redactOutput: text => vault.redactSecrets(text),
			restartBackoffMs: [40, 80, 120],
			crashWindowMs: 10_000,
			maxCrashesInWindow: 2,
		});
		labsToDispose.push(lab);

		await lab.writeScript(
			"services/secret-crasher.mjs",
			[
				'process.stderr.write("boom vault=" + (process.env.CRASH_TOKEN ?? "") + " raw=sk-ant-api03-abcdef1234567890abcdef\\n");',
				"process.exit(17);",
			].join("\n"),
		);

		await lab.startService("secret-crasher", "services/secret-crasher.mjs", { envKeys: ["CRASH_TOKEN"] });
		await waitForCondition(() => {
			const st = lab.getServiceStatus("secret-crasher");
			return Boolean(st && !st.running && st.lastError?.includes("Stopped after 2 crashes"));
		});

		const st = lab.getServiceStatus("secret-crasher");
		expect(st?.lastError).toContain("boom vault=[VAULT:CRASH_TOKEN]");
		expect(st?.lastError).toContain("raw=[REDACTED]");
		expect(st?.lastError).not.toContain(opaqueSecret);
		expect(st?.lastError).not.toContain("sk-ant-api03");
	});

	it("enforces minimal env allowlist (never leaks SUPERVISOR_TOKEN/OMP_BOT_*) and strict opt-in vault envKeys", async () => {
		const labDir = await makeTempDir("omp-bot-lab-env-");
		const vaultDir = await makeTempDir("omp-bot-lab-env-vault-");
		const vault = new BotSecretVault(vaultDir);
		await vault.setSecret("SECRET_A", "secretValueAlpha_123456");
		await vault.setSecret("SECRET_B", "secretValueBeta_654321");

		const prevSupervisorToken = process.env.SUPERVISOR_TOKEN;
		const prevBotSecret = process.env.OMP_BOT_HOST_TOKEN;
		process.env.SUPERVISOR_TOKEN = "privileged-supervisor-token-do-not-leak";
		process.env.OMP_BOT_HOST_TOKEN = "privileged-bot-token-do-not-leak";

		try {
			const lab = new BotLab(labDir, {
				getVaultEnv: () => vault.getSecretValues(),
				redactOutput: text => vault.redactSecrets(text),
			});
			labsToDispose.push(lab);

			await lab.writeScript(
				"scripts/inspect-env.mjs",
				[
					"console.log(JSON.stringify({",
					"  hasSupervisor: process.env.SUPERVISOR_TOKEN !== undefined,",
					"  hasBotHost: process.env.OMP_BOT_HOST_TOKEN !== undefined,",
					"  hasSecretA: process.env.SECRET_A !== undefined,",
					"  hasSecretB: process.env.SECRET_B !== undefined,",
					"  hasPath: typeof process.env.PATH === 'string' && process.env.PATH.length > 0,",
					"}));",
				].join("\n"),
			);

			// 1. Omitted envKeys injects ZERO Vault secrets and strips privileged host env vars.
			const runOmitted = await lab.runScript("scripts/inspect-env.mjs");
			expect(runOmitted.ok).toBe(true);
			expect(JSON.parse(runOmitted.stdout.trim())).toEqual({
				hasSupervisor: false,
				hasBotHost: false,
				hasSecretA: false,
				hasSecretB: false,
				hasPath: true,
			});

			// 2. Empty envKeys also injects ZERO Vault secrets.
			const runEmpty = await lab.runScript("scripts/inspect-env.mjs", { envKeys: [] });
			expect(runEmpty.ok).toBe(true);
			expect(JSON.parse(runEmpty.stdout.trim())).toEqual({
				hasSupervisor: false,
				hasBotHost: false,
				hasSecretA: false,
				hasSecretB: false,
				hasPath: true,
			});

			// 3. Explicit envKeys injects ONLY the requested key and still strips host env vars.
			const runSelected = await lab.runScript("scripts/inspect-env.mjs", { envKeys: ["SECRET_A"] });
			expect(runSelected.ok).toBe(true);
			expect(JSON.parse(runSelected.stdout.trim())).toEqual({
				hasSupervisor: false,
				hasBotHost: false,
				hasSecretA: true,
				hasSecretB: false,
				hasPath: true,
			});

			// 4. Invalid envKeys are rejected.
			await expect(lab.runScript("scripts/inspect-env.mjs", { envKeys: ["invalid-key"] })).rejects.toThrow(
				/Invalid vault envKey/i,
			);
		} finally {
			if (prevSupervisorToken === undefined) delete process.env.SUPERVISOR_TOKEN;
			else process.env.SUPERVISOR_TOKEN = prevSupervisorToken;
			if (prevBotSecret === undefined) delete process.env.OMP_BOT_HOST_TOKEN;
			else process.env.OMP_BOT_HOST_TOKEN = prevBotSecret;
		}
	});

	it("rejects external absolute cwd by default and permits it only when allowExternalCwd is true", async () => {
		const labDir = await makeTempDir("omp-bot-lab-cwd-");
		const outsideDir = await makeTempDir("omp-bot-lab-cwd-outside-");

		const restrictedLab = new BotLab(labDir);
		labsToDispose.push(restrictedLab);
		await restrictedLab.writeScript("scripts/pwd.mjs", "console.log(process.cwd());\n");

		// External absolute path must be rejected by default.
		await expect(restrictedLab.runScript("scripts/pwd.mjs", { cwd: outsideDir })).rejects.toThrow(
			/External cwd rejected/i,
		);
		// Symlink inside labRoot pointing outside must also be rejected.
		await fs.symlink(outsideDir, path.join(labDir, "scripts", "outside-dir-link"));
		await expect(
			restrictedLab.runScript("scripts/pwd.mjs", { cwd: path.join(labDir, "scripts", "outside-dir-link") }),
		).rejects.toThrow(/External cwd rejected/i);
		// .git inside labRoot must be rejected as cwd.
		await expect(restrictedLab.runScript("scripts/pwd.mjs", { cwd: path.join(labDir, ".git") })).rejects.toThrow(
			/\.git/i,
		);

		// Subdirectory inside labRoot works (both relative and absolute).
		const relRun = await restrictedLab.runScript("scripts/pwd.mjs", { cwd: "scripts" });
		expect(relRun.ok).toBe(true);
		expect(await fs.realpath(relRun.stdout.trim())).toBe(await fs.realpath(path.join(labDir, "scripts")));

		const absInsideRun = await restrictedLab.runScript("scripts/pwd.mjs", { cwd: path.join(labDir, "scripts") });
		expect(absInsideRun.ok).toBe(true);
		expect(await fs.realpath(absInsideRun.stdout.trim())).toBe(await fs.realpath(path.join(labDir, "scripts")));

		// Explicit opt-in allows external cwd.
		const externalLab = new BotLab(labDir, { allowExternalCwd: true });
		labsToDispose.push(externalLab);
		const extRun = await externalLab.runScript("scripts/pwd.mjs", { cwd: outsideDir });
		expect(extRun.ok).toBe(true);
		expect(await fs.realpath(extRun.stdout.trim())).toBe(await fs.realpath(outsideDir));
	});

	it("passes --experimental-strip-types for Node/Electron TS fallbacks and never caches null executable probe misses", async () => {
		const tsPath = "/tmp/example.ts";
		const jsPath = "/tmp/example.mjs";

		const nodeTsRunner = await resolveScriptRunner(tsPath, {
			isBunRuntime: false,
			findExecutable: async bin => (bin === "node" ? "/usr/local/bin/node" : null),
			checkNodeVersion: async () => true,
		});
		expect(nodeTsRunner).toEqual({
			command: "/usr/local/bin/node",
			prefixArgs: ["--experimental-strip-types", tsPath],
		});

		// System node < 22.6 falls back to Electron's built-in Node (with ELECTRON_RUN_AS_NODE) for .ts scripts.
		const oldNodeElectronFallback = await resolveScriptRunner(tsPath, {
			isBunRuntime: false,
			findExecutable: async bin => (bin === "node" ? "/usr/local/bin/node" : null),
			checkNodeVersion: async () => false,
			isElectronRuntime: true,
		});
		expect(oldNodeElectronFallback).toEqual({
			command: process.execPath,
			prefixArgs: ["--experimental-strip-types", tsPath],
			extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
		});

		// System node < 22.6 outside Electron falls back to current Node >= 22.6 process.execPath without ELECTRON_RUN_AS_NODE.
		const oldNodeCurrentFallback = await resolveScriptRunner(tsPath, {
			isBunRuntime: false,
			findExecutable: async bin => (bin === "node" ? "/usr/local/bin/node" : null),
			checkNodeVersion: async () => false,
			isElectronRuntime: false,
			currentNodeVersion: "22.15.0",
		});
		expect(oldNodeCurrentFallback).toEqual({
			command: process.execPath,
			prefixArgs: ["--experimental-strip-types", tsPath],
		});

		// Plain .mjs scripts do NOT require strip-types so system node < 22.6 is still used directly.
		const nodeJsRunner = await resolveScriptRunner(jsPath, {
			isBunRuntime: false,
			findExecutable: async bin => (bin === "node" ? "/usr/local/bin/node" : null),
			checkNodeVersion: async () => false,
		});
		expect(nodeJsRunner).toEqual({
			command: "/usr/local/bin/node",
			prefixArgs: [jsPath],
		});

		// Version parsing & non-existent node binary check.
		expect(parseNodeSupportsStripTypes("v22.6.0")).toBe(true);
		expect(parseNodeSupportsStripTypes("v22.15.0\n")).toBe(true);
		expect(parseNodeSupportsStripTypes("v23.0.0")).toBe(true);
		expect(parseNodeSupportsStripTypes("v22.5.9")).toBe(false);
		expect(parseNodeSupportsStripTypes("v20.18.1")).toBe(false);
		expect(parseNodeSupportsStripTypes("invalid")).toBe(false);
		expect(await nodeSupportsStripTypes("/nonexistent/path/to/node-omp-test")).toBe(false);

		const electronTsRunner = await resolveScriptRunner("/tmp/mod.mts", {
			isBunRuntime: false,
			findExecutable: async () => null,
		});
		expect(electronTsRunner).toEqual({
			command: process.execPath,
			prefixArgs: ["--experimental-strip-types", "/tmp/mod.mts"],
			extraEnv: { ELECTRON_RUN_AS_NODE: "1" },
		});

		// Verify findExecutableOnPath does NOT permanently cache null misses.
		const binDir = await makeTempDir("omp-bot-lab-bin-");
		const uniqueBin = `omp-test-probe-${Date.now()}-${Math.random().toString(16).slice(2)}`;
		const prevPath = process.env.PATH;
		process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
		try {
			expect(await findExecutableOnPath(uniqueBin)).toBeNull();
			const binPath = path.join(binDir, uniqueBin);
			await fs.writeFile(binPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });
			expect(await findExecutableOnPath(uniqueBin)).toBe(binPath);
		} finally {
			if (prevPath === undefined) delete process.env.PATH;
			else process.env.PATH = prevPath;
		}
	});

	it("strictly enforces the path jail against traversal, .git access, invalid subdirs, and symlink escapes", async () => {
		const labDir = await makeTempDir("omp-bot-lab-jail-");
		const outsideDir = await makeTempDir("omp-bot-lab-outside-");
		const lab = new BotLab(labDir);
		labsToDispose.push(lab);
		await lab.ensureInitialized();

		for (const badPath of [
			"../escape.mjs",
			"/etc/passwd",
			".git/config",
			"scripts/../../outside.mjs",
			"manifest.json",
			"unknown/foo.mjs",
			"scripts/a\0b.mjs",
		]) {
			await expect(lab.writeScript(badPath, "console.log(1)")).rejects.toThrow();
		}

		// Symlink inside scripts/ pointing outside labRoot must be rejected.
		const outsideScript = path.join(outsideDir, "evil.mjs");
		await fs.writeFile(outsideScript, "console.log('escaped')", "utf8");
		await fs.symlink(outsideScript, path.join(labDir, "scripts", "link.mjs"));

		await expect(lab.runScript("scripts/link.mjs")).rejects.toThrow(/escapes|symlink/i);
		await expect(lab.writeScript("scripts/link.mjs", "x")).rejects.toThrow(/escapes|symlink/i);

		// P0-07: Dangling symlink pointing to nonexistent file outside labRoot MUST be rejected without creating target!
		const danglingOutside = path.join(outsideDir, "dangling-pwned.mjs");
		await fs.symlink(danglingOutside, path.join(labDir, "scripts", "dangling.mjs"));
		await expect(lab.writeScript("scripts/dangling.mjs", "console.log('pwn')")).rejects.toThrow(/escapes|symlink/i);
		await expect(lab.runScript("scripts/dangling.mjs")).rejects.toThrow(/escapes|symlink/i);
		await expect(lab.deleteScript("scripts/dangling.mjs")).rejects.toThrow(/escapes|symlink/i);
		await expect(fs.stat(danglingOutside)).rejects.toThrow();

		// P0-07: In-jail symlink targeting another file inside labRoot is also rejected.
		await lab.writeScript("scripts/real.mjs", "console.log('real');\n");
		await fs.symlink(path.join(labDir, "scripts", "real.mjs"), path.join(labDir, "scripts", "alias.mjs"));
		await expect(lab.writeScript("scripts/alias.mjs", "console.log('overwritten')")).rejects.toThrow(
			/escapes|symlink/i,
		);
		expect(await fs.readFile(path.join(labDir, "scripts", "real.mjs"), "utf8")).toContain("real");
	});

	it("releases concurrency slots immediately when service spawn fails with ENOENT or EACCES", async () => {
		const labDir = await makeTempDir("omp-bot-lab-spawn-err-");
		const lab = new BotLab(labDir, { maxServices: 1 });
		labsToDispose.push(lab);

		// 1. Executable file with nonexistent shebang triggers real ENOENT on spawn.
		await lab.writeScript("services/bad-shebang.bin", "#!/nonexistent/omp-lab-interp\necho hi\n", {
			executable: true,
		});
		await lab.startService("bad-enoent", "services/bad-shebang.bin").catch(() => undefined);

		await waitForCondition(() => {
			const st = lab.getServiceStatus("bad-enoent");
			return Boolean(st && !st.running && st.pid === null && st.lastError);
		});
		expect(lab.getServiceStatus("bad-enoent")?.running).toBe(false);

		// Concurrency slot (maxServices: 1) MUST be free for a healthy service!
		await lab.writeScript("services/good.mjs", "setInterval(() => {}, 500);\n");
		const good = await lab.startService("good-after-enoent", "services/good.mjs");
		expect(good.running).toBe(true);
		expect(good.pid).toBeGreaterThan(0);
		await lab.stopService("good-after-enoent");

		// 2. Non-executable file without known extension triggers real EACCES on POSIX.
		if (process.platform !== "win32") {
			await lab.writeScript("services/no-exec.bin", "#!/bin/sh\necho hi\n", { executable: false });
			await fs.chmod(path.join(labDir, "services", "no-exec.bin"), 0o644);
			await lab.startService("bad-eacces", "services/no-exec.bin").catch(() => undefined);

			await waitForCondition(() => {
				const st = lab.getServiceStatus("bad-eacces");
				return Boolean(st && !st.running && st.pid === null && st.lastError);
			});

			const good2 = await lab.startService("good-after-eacces", "services/good.mjs");
			expect(good2.running).toBe(true);
			await lab.stopService("good-after-eacces");
		}

		// 3. Invalid envKeys rejection during async spawn setup must NOT leak a slot or trigger unhandled rejection.
		await expect(lab.startService("bad-env-svc", "services/good.mjs", { envKeys: ["invalid-key"] })).rejects.toThrow(
			/Invalid vault envKey/i,
		);
		const good3 = await lab.startService("good-after-env-err", "services/good.mjs");
		expect(good3.running).toBe(true);
	});

	it("prevents orphan spawns when stopService or dispose races with async Vault decryption", async () => {
		// Case 1: stopService called while getVaultEnv is still awaiting.
		const labDir1 = await makeTempDir("omp-bot-lab-race-stop-");
		const marker1 = path.join(labDir1, "spawned-stop-race.txt");
		const gate1 = Promise.withResolvers<Record<string, string>>();
		const vaultCalled1 = Promise.withResolvers<void>();

		const lab1 = new BotLab(labDir1, {
			getVaultEnv: async () => {
				vaultCalled1.resolve();
				return gate1.promise;
			},
		});
		labsToDispose.push(lab1);

		await lab1.writeScript(
			"services/marker.mjs",
			[
				'import * as fs from "node:fs";',
				`fs.writeFileSync(${JSON.stringify(marker1)}, String(process.pid));`,
				"setInterval(() => {}, 1_000);",
			].join("\n"),
		);

		const startPromise1 = lab1.startService("raced-stop", "services/marker.mjs", { envKeys: ["SLOW_SECRET"] });
		await vaultCalled1.promise;
		const stopPromise1 = lab1.stopService("raced-stop");
		gate1.resolve({ SLOW_SECRET: "secret-value-123456" });

		const [startStatus1, stopStatus1] = await Promise.all([startPromise1, stopPromise1]);
		expect(startStatus1.running).toBe(false);
		expect(stopStatus1?.running).toBe(false);
		expect(lab1.getServiceStatus("raced-stop")?.pid).toBeNull();
		await new Promise(resolve => setTimeout(resolve, 120));
		await expect(fs.stat(marker1)).rejects.toThrow();

		// Case 2: disposeAndWait called while getVaultEnv is still awaiting.
		const labDir2 = await makeTempDir("omp-bot-lab-race-dispose-");
		const marker2 = path.join(labDir2, "spawned-dispose-race.txt");
		const gate2 = Promise.withResolvers<Record<string, string>>();
		const vaultCalled2 = Promise.withResolvers<void>();

		const lab2 = new BotLab(labDir2, {
			getVaultEnv: async () => {
				vaultCalled2.resolve();
				return gate2.promise;
			},
		});
		labsToDispose.push(lab2);

		await lab2.writeScript(
			"services/marker.mjs",
			[
				'import * as fs from "node:fs";',
				`fs.writeFileSync(${JSON.stringify(marker2)}, String(process.pid));`,
				"setInterval(() => {}, 1_000);",
			].join("\n"),
		);

		const startPromise2 = lab2.startService("raced-dispose", "services/marker.mjs", { envKeys: ["SLOW_SECRET"] });
		await vaultCalled2.promise;
		let disposeDone = false;
		const disposePromise2 = lab2.disposeAndWait().then(() => {
			disposeDone = true;
		});
		await new Promise(resolve => setTimeout(resolve, 40));
		// disposeAndWait must wait for the in-flight spawn to settle before resolving.
		expect(disposeDone).toBe(false);

		gate2.resolve({ SLOW_SECRET: "secret-value-654321" });
		await Promise.all([startPromise2, disposePromise2]);
		expect(disposeDone).toBe(true);
		expect(lab2.getServiceStatus("raced-dispose")?.running).toBe(false);
		await new Promise(resolve => setTimeout(resolve, 120));
		await expect(fs.stat(marker2)).rejects.toThrow();
	});

	it("persists managed services in services-state.json (without secret values), preserves them across dispose, and restores them cleanly", async () => {
		const labDir = await makeTempDir("omp-bot-lab-persist-");
		const vaultDir = await makeTempDir("omp-bot-lab-persist-vault-");
		const vault = new BotSecretVault(vaultDir);
		const secretVal = "persistedDaemonSecret_44556677";
		await vault.setSecret("DAEMON_SECRET", secretVal);

		const lab1 = new BotLab(labDir, {
			getVaultEnv: () => vault.getSecretValues(),
			redactOutput: text => vault.redactSecrets(text),
			restartBackoffMs: [30, 60],
			crashWindowMs: 10_000,
			maxCrashesInWindow: 2,
		});
		labsToDispose.push(lab1);

		await lab1.writeScript(
			"services/worker.mjs",
			[
				'console.log("READY arg=" + (process.argv[2] ?? "") + " len=" + (process.env.DAEMON_SECRET ?? "").length + " leak=" + (process.env.DAEMON_SECRET ?? ""));',
				"setInterval(() => {}, 500);",
			].join("\n"),
		);
		await lab1.writeScript("services/ephemeral.mjs", "setInterval(() => {}, 500);\n");
		await lab1.writeScript("services/crasher.mjs", "process.exit(9);\n");

		await lab1.startService("worker-alpha", "services/worker.mjs", {
			args: ["--mode=persist"],
			envKeys: ["DAEMON_SECRET"],
		});
		await lab1.startService("worker-ephemeral", "services/ephemeral.mjs");
		await lab1.startService("worker-crasher", "services/crasher.mjs");

		// Explicit stopService removes worker-ephemeral from services-state.json.
		await lab1.stopService("worker-ephemeral");

		// Crash circuit breaker also removes worker-crasher from services-state.json.
		await waitForCondition(() => {
			const st = lab1.getServiceStatus("worker-crasher");
			return Boolean(st && !st.running && st.lastError?.includes("Stopped after 2 crashes"));
		});

		const statePath = path.join(labDir, "services-state.json");
		await waitForCondition(() => true);
		// Wait briefly for best-effort crasher state removal to finish.
		await new Promise(resolve => setTimeout(resolve, 60));

		const rawState = await fs.readFile(statePath, "utf8");
		// NEVER store decrypted secret values on disk!
		expect(rawState).not.toContain(secretVal);
		const parsedState = JSON.parse(rawState) as {
			version: number;
			services: Array<{ name: string; scriptPath: string; args: string[]; envKeys?: string[]; cwd: string }>;
		};
		expect(parsedState.version).toBe(1);
		expect(parsedState.services).toHaveLength(1);
		expect(parsedState.services[0]).toMatchObject({
			name: "worker-alpha",
			scriptPath: "services/worker.mjs",
			args: ["--mode=persist"],
			envKeys: ["DAEMON_SECRET"],
		});
		if (process.platform !== "win32") {
			const stat = await fs.stat(statePath);
			expect(stat.mode & 0o777).toBe(0o600);
		}

		// Disposing lab1 must terminate the process cleanly WITHOUT removing services-state.json entries.
		await lab1.disposeAndWait();
		expect(lab1.getServiceStatus("worker-alpha")?.running).toBe(false);

		// Inject a missing-script entry to verify restorePersistedServices skips it cleanly without throwing.
		parsedState.services.push({
			name: "missing-svc",
			scriptPath: "services/does-not-exist.mjs",
			args: [],
			cwd: labDir,
		});
		await fs.writeFile(statePath, `${JSON.stringify(parsedState, null, 2)}\n`, { mode: 0o600 });

		const lab2 = new BotLab(labDir, {
			getVaultEnv: () => vault.getSecretValues(),
			redactOutput: text => vault.redactSecrets(text),
		});
		labsToDispose.push(lab2);

		const restored = await lab2.restorePersistedServices();
		expect(restored).toHaveLength(1);
		expect(restored[0]?.name).toBe("worker-alpha");
		expect(restored[0]?.running).toBe(true);
		expect(restored[0]?.pid).toBeGreaterThan(0);

		await waitForCondition(() => lab2.getServiceLogs("worker-alpha").some(line => line.includes("READY arg=")));
		const logs = lab2.getServiceLogs("worker-alpha").join("\n");
		expect(logs).toContain(`READY arg=--mode=persist len=${secretVal.length} leak=[VAULT:DAEMON_SECRET]`);
		expect(logs).not.toContain(secretVal);
	});

	it("caches Vault redaction needles in memory across noisy daemon logs without re-reading Vault per line", async () => {
		const labDir = await makeTempDir("omp-bot-lab-redact-cache-");
		const vaultDir = await makeTempDir("omp-bot-lab-redact-cache-vault-");
		const vault = new BotSecretVault(vaultDir);
		const injectedSecret = "injectedStreamSecret_11112222";
		const ambientSecret = "ambientVaultSecret_33334444";
		await vault.setSecret("INJECTED_KEY", injectedSecret);
		await vault.setSecret("AMBIENT_KEY", ambientSecret);

		let vaultEnvReads = 0;
		let redactOutputCalls = 0;

		const lab = new BotLab(labDir, {
			getVaultEnv: async () => {
				vaultEnvReads += 1;
				return vault.getSecretValues();
			},
			redactOutput: async text => {
				redactOutputCalls += 1;
				return vault.redactSecrets(text);
			},
			vaultRedactionCacheTtlMs: 30_000,
		});
		labsToDispose.push(lab);

		await lab.writeScript(
			"services/noisy.mjs",
			[
				`const ambient = ${JSON.stringify(ambientSecret)};`,
				"for (let i = 0; i < 25; i++) {",
				'  console.log("LINE_" + i + " inj=" + (process.env.INJECTED_KEY ?? "") + " amb=" + ambient);',
				"}",
				"setInterval(() => {}, 500);",
			].join("\n"),
		);

		await lab.startService("noisy", "services/noisy.mjs", { envKeys: ["INJECTED_KEY"] });
		await waitForCondition(() => lab.getServiceLogs("noisy").length >= 25);

		const logs = lab.getServiceLogs("noisy");
		expect(logs).toHaveLength(25);
		for (let i = 0; i < 25; i++) {
			expect(logs[i]).toBe(`LINE_${i} inj=[VAULT:INJECTED_KEY] amb=[VAULT:AMBIENT_KEY]`);
		}
		// Must NEVER invoke disk-reading redactOutput per log line, and must read Vault at most once for all 25 lines!
		expect(redactOutputCalls).toBe(0);
		expect(vaultEnvReads).toBe(1);

		// Rotating/adding a new secret + invalidating cache refreshes once and redacts the new secret immediately.
		const newSecret = "rotatedBrandNewSecret_55556666";
		await vault.setSecret("NEW_KEY", newSecret);
		lab.invalidateVaultRedactionCache();

		await lab.writeScript(
			"services/noisy-after-rotate.mjs",
			[`console.log("ROTATED=" + ${JSON.stringify(newSecret)});`, "setInterval(() => {}, 500);"].join("\n"),
		);
		await lab.startService("noisy-rotated", "services/noisy-after-rotate.mjs");
		await waitForCondition(() => lab.getServiceLogs("noisy-rotated").some(line => line.includes("ROTATED=")));

		expect(lab.getServiceLogs("noisy-rotated")[0]).toBe("ROTATED=[VAULT:NEW_KEY]");
		expect(redactOutputCalls).toBe(0);
		expect(vaultEnvReads).toBe(2);
	});

	it("serializes concurrent startService and restorePersistedServices per service name without leaving orphan daemons (P1-7)", async () => {
		const labDir = await makeTempDir("omp-bot-lab-concurrent-start-");
		const pidLogPath = path.join(labDir, "spawned-pids.log");
		let vaultReads = 0;

		const isPidAlive = (pid: number): boolean => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};

		const lab1 = new BotLab(labDir, {
			getVaultEnv: async () => {
				vaultReads += 1;
				// Introduce async jitter before spawn to maximize concurrency overlap without locking.
				await new Promise(resolve => setTimeout(resolve, vaultReads % 2 === 0 ? 35 : 5));
				return { CONC_KEY: "secret-concurrency-value" };
			},
		});
		labsToDispose.push(lab1);

		await lab1.writeScript(
			"services/daemon.mjs",
			[
				'import * as fs from "node:fs";',
				`fs.appendFileSync(${JSON.stringify(pidLogPath)}, String(process.pid) + "\\n");`,
				'console.log("PID=" + process.pid);',
				"setInterval(() => {}, 1_000);",
			].join("\n"),
		);

		// 1. Concurrent startService calls for the same service name must serialize cleanly with zero orphan daemons.
		const [stA, stB] = await Promise.all([
			lab1.startService("dup-daemon", "services/daemon.mjs", { envKeys: ["CONC_KEY"] }),
			lab1.startService("dup-daemon", "services/daemon.mjs", { envKeys: ["CONC_KEY"] }),
		]);
		expect(stA.pid).toBeGreaterThan(0);
		expect(stB.pid).toBeGreaterThan(0);
		expect(stA.pid).not.toBe(stB.pid);
		const liveAfterStart = lab1.getServiceStatus("dup-daemon");
		expect(liveAfterStart?.running).toBe(true);
		expect(liveAfterStart?.pid).toBe(stB.pid);

		// Wait until the winning daemon finishes booting so any spawned processes would have reported in.
		await waitForCondition(() => lab1.getServiceLogs("dup-daemon").some(l => l.includes(`PID=${stB.pid}`)));
		// The first process MUST already have been terminated cleanly before the second started.
		expect(isPidAlive(stA.pid!)).toBe(false);
		expect(isPidAlive(stB.pid!)).toBe(true);

		const recordedPids1 = (await fs.readFile(pidLogPath, "utf8"))
			.trim()
			.split("\n")
			.map(line => Number.parseInt(line, 10))
			.filter(pid => Number.isInteger(pid) && pid > 0);
		for (const pid of recordedPids1) {
			if (pid === liveAfterStart?.pid) {
				expect(isPidAlive(pid)).toBe(true);
			} else {
				expect(isPidAlive(pid)).toBe(false);
			}
		}

		// Dispose lab1 (preserving services-state.json) and race restorePersistedServices() with startService("dup-daemon").
		await lab1.disposeAndWait();
		await fs.writeFile(pidLogPath, "", "utf8");

		const lab2 = new BotLab(labDir, {
			getVaultEnv: async () => {
				await new Promise(resolve => setTimeout(resolve, 25));
				return { CONC_KEY: "secret-concurrency-value" };
			},
		});
		labsToDispose.push(lab2);

		const [restoredList, startedStatus] = await Promise.all([
			lab2.restorePersistedServices(),
			lab2.startService("dup-daemon", "services/daemon.mjs", { envKeys: ["CONC_KEY"] }),
		]);

		const liveAfterRace = lab2.getServiceStatus("dup-daemon");
		expect(liveAfterRace?.running).toBe(true);
		expect(liveAfterRace?.pid).toBeGreaterThan(0);

		await waitForCondition(() =>
			lab2.getServiceLogs("dup-daemon").some(l => l.includes(`PID=${liveAfterRace!.pid}`)),
		);
		const seenPids = new Set<number>();
		for (const st of [...restoredList, startedStatus]) {
			if (st.pid) seenPids.add(st.pid);
		}
		for (const line of (await fs.readFile(pidLogPath, "utf8")).trim().split("\n")) {
			const parsed = Number.parseInt(line, 10);
			if (Number.isInteger(parsed) && parsed > 0) seenPids.add(parsed);
		}
		const alivePids = [...seenPids].filter(pid => isPidAlive(pid));
		expect(alivePids).toEqual([liveAfterRace!.pid!]);

		await lab2.stopService("dup-daemon");
		expect(isPidAlive(liveAfterRace!.pid!)).toBe(false);
	});

	it("kills active runScript child processes cleanly during disposeAndWait (P0-07/P2-30)", async () => {
		const labDir = await makeTempDir("omp-bot-lab-active-script-");
		const pidFile = path.join(labDir, "active-script.pid");
		const lab = new BotLab(labDir);
		labsToDispose.push(lab);

		await lab.writeScript(
			"scripts/long-runner.mjs",
			[
				'import * as fs from "node:fs";',
				`fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
				"setInterval(() => {}, 500);",
			].join("\n"),
		);

		const runPromise = lab.runScript("scripts/long-runner.mjs", { timeoutMs: 60_000 });
		let childPid = 0;
		await waitForCondition(() => {
			try {
				const raw = nodeFs.readFileSync(pidFile, "utf8").trim();
				childPid = Number.parseInt(raw, 10);
				return Number.isInteger(childPid) && childPid > 0;
			} catch {
				return false;
			}
		});

		await lab.disposeAndWait();
		const res = await runPromise;
		expect(res.ok).toBe(false);
		let alive = false;
		try {
			process.kill(childPid, 0);
			alive = true;
		} catch {
			alive = false;
		}
		expect(alive).toBe(false);
	});

	it("wraps Windows .cmd/.bat spawns safely via cmd.exe /d /s /c and resolves .ps1 scripts (W2-10)", async () => {
		// Non-Windows or non-batch commands pass through unchanged.
		expect(resolveWindowsBatchSpawn("/usr/bin/node", ["-v"], { platform: "darwin" })).toEqual({
			command: "/usr/bin/node",
			args: ["-v"],
		});
		expect(resolveWindowsBatchSpawn("C:\\Program Files\\nodejs\\node.exe", ["-v"], { platform: "win32" })).toEqual({
			command: "C:\\Program Files\\nodejs\\node.exe",
			args: ["-v"],
		});

		// Windows .cmd/.bat files wrap safe arguments via cmd.exe /d /s /c with windowsVerbatimArguments: true
		// and double trailing backslashes so Windows CRT argv parsing never escapes the closing quote.
		const wrapped = resolveWindowsBatchSpawn(
			"C:\\Program Files (x86)\\Tools\\bun.cmd",
			["run", "--mode=persist", "C:\\work\\dir\\", "scripts/check.ts"],
			{
				platform: "win32",
				comspec: "C:\\Windows\\System32\\cmd.exe",
			},
		);
		expect(wrapped.command).toBe("C:\\Windows\\System32\\cmd.exe");
		expect(wrapped.windowsVerbatimArguments).toBe(true);
		expect(wrapped.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
		expect(wrapped.args[3]).toBe(
			'""C:\\Program Files (x86)\\Tools\\bun.cmd" "run" "--mode=persist" "C:\\work\\dir\\\\" "scripts/check.ts""',
		);

		// RT-01: BatBadBut / cmd.exe injection payloads (quotes, control chars, %/! expansion, &|<>^ metacharacters) MUST throw!
		for (const badArg of [
			'a"b',
			'a" & calc.exe',
			"%SECRET%&calc",
			"%PATH%",
			"!SECRET!",
			"foo|calc",
			"foo>out.txt",
			"foo<in.txt",
			"a^&b",
			"ok\ncalc",
			"ok\rcalc",
			"ok\0calc",
		]) {
			expect(
				() => resolveWindowsBatchSpawn("C:\\tool.bat", [badArg], { platform: "win32" }),
				`Expected BatBadBut rejection for ${JSON.stringify(badArg)}`,
			).toThrow(/Unsafe quote, control character, or cmd\.exe metacharacter/i);
		}
		expect(() => resolveWindowsBatchSpawn("C:\\evil&calc.cmd", ["-v"], { platform: "win32" })).toThrow(
			/Unsafe quote, control character, or cmd\.exe metacharacter/i,
		);

		// .ps1 script runner resolves pwsh or Windows powershell.exe with non-interactive bypass flags.
		const ps1Win = await resolveScriptRunner("C:\\lab\\scripts\\check.ps1", {
			platform: "win32",
			findExecutable: async () => null,
		});
		expect(ps1Win).toEqual({
			command: "powershell.exe",
			prefixArgs: [
				"-NoProfile",
				"-NonInteractive",
				"-ExecutionPolicy",
				"Bypass",
				"-File",
				"C:\\lab\\scripts\\check.ps1",
			],
		});
	});
});
