import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BotLab, findExecutableOnPath, resolveScriptRunner } from "./bot-lab";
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
		});
		expect(nodeTsRunner).toEqual({
			command: "/usr/local/bin/node",
			prefixArgs: ["--experimental-strip-types", tsPath],
		});

		const nodeJsRunner = await resolveScriptRunner(jsPath, {
			isBunRuntime: false,
			findExecutable: async bin => (bin === "node" ? "/usr/local/bin/node" : null),
		});
		expect(nodeJsRunner).toEqual({
			command: "/usr/local/bin/node",
			prefixArgs: [jsPath],
		});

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

		await expect(lab.runScript("scripts/link.mjs")).rejects.toThrow(/escapes/i);
		await expect(lab.writeScript("scripts/link.mjs", "x")).rejects.toThrow(/escapes/i);
	});
});
