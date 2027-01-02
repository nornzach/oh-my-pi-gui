import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Store from "electron-store";
import { describe, expect, it, vi } from "vitest";
import type {
	CommandOutputFrame,
	PromptResultFrame,
	SessionSettledFrame,
	SidecarStatus,
	SidecarStatusPayload,
} from "../shared/rpc-types";
import { missingSidecarMessage, type SidecarFailureReport, SidecarManager } from "./sidecar";

async function waitForReady(sidecar: SidecarManager): Promise<void> {
	const ready = Promise.withResolvers<void>();
	const onStatus = ({ status }: { status: SidecarStatus }) => {
		if (status === "ready") ready.resolve();
	};
	sidecar.on("status", onStatus);
	try {
		await ready.promise;
	} finally {
		sidecar.off("status", onStatus);
	}
}

/**
 * A fake omp that logs each spawn's argv and every command, raises one
 * extension prompt at boot, and answers `switch_session` per `onSwitch`:
 * "ok", "cancel", or "model" (the saved model is gone until the switch names
 * one explicitly). `bootMs` delays its ready frame.
 */
async function writeSwitchingSidecar(dir: string, onSwitch: "ok" | "cancel" | "model", bootMs = 0) {
	const spawnLog = path.join(dir, "spawns.jsonl");
	const commandLog = path.join(dir, "commands.jsonl");
	const binaryPath = path.join(dir, "fake-sidecar.ts");
	await fs.writeFile(
		binaryPath,
		[
			"#!/usr/bin/env bun",
			'import * as fs from "node:fs";',
			'import { createInterface } from "node:readline";',
			`fs.appendFileSync(${JSON.stringify(spawnLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
			'const out = (frame: object) => process.stdout.write(JSON.stringify(frame) + "\\n");',
			`await Bun.sleep(${bootMs});`,
			'out({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });',
			'out({ type: "extension_ui_request", id: "boot-prompt", method: "confirm", title: "Trust?", message: "ok?" });',
			'createInterface({ input: process.stdin }).on("line", line => {',
			`\tfs.appendFileSync(${JSON.stringify(commandLog)}, line + "\\n");`,
			"\tconst command = JSON.parse(line);",
			'\tconst reply = (fields: object) => out({ type: "response", id: command.id, command: command.type, ...fields });',
			'\tif (command.type === "get_state") return reply({ success: true, data: { model: { provider: "local", id: "default-model" } } });',
			'\tif (command.type !== "switch_session") return reply({ success: true, data: {} });',
			`\tconst mode = ${JSON.stringify(onSwitch)};`,
			'\tif (mode === "cancel") return reply({ success: true, data: { cancelled: true } });',
			'\tif (mode === "model" && !command.provider) return reply({ success: false, error: "Could not restore model gone/model-x" });',
			"\treply({ success: true, data: { cancelled: false } });",
			"});",
		].join("\n"),
	);
	await fs.chmod(binaryPath, 0o755);
	const readLines = async (file: string): Promise<unknown[]> => {
		try {
			return (await fs.readFile(file, "utf8"))
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line) as unknown);
		} catch {
			return [];
		}
	};
	return {
		binaryPath,
		spawns: () => readLines(spawnLog),
		commands: async () => (await readLines(commandLog)) as Array<Record<string, unknown>>,
	};
}

describe("SidecarManager", () => {
	it("passes the active session path on a manual restart", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-"));
		const logPath = path.join(tempDir, "argv.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		const sessionPath = path.join(tempDir, "session.jsonl");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nimport * as fs from "node:fs/promises";\nawait fs.writeFile(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");\nprocess.stdin.resume();\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		try {
			const firstReady = waitForReady(sidecar);
			sidecar.start();
			await firstReady;

			const restarted = waitForReady(sidecar);
			sidecar.restart(undefined, sessionPath);
			await restarted;

			const launch: unknown = JSON.parse(await fs.readFile(logPath, "utf8"));
			expect(launch).toEqual(["--mode", "rpc-ui", "--session", sessionPath]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("restarts fresh, without auto-resuming the folder's latest session, when asked", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-restart-fresh-"));
		const logPath = path.join(tempDir, "argv.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nimport * as fs from "node:fs/promises";\nawait fs.writeFile(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");\nprocess.stdin.resume();\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		try {
			const firstReady = waitForReady(sidecar);
			sidecar.start();
			await firstReady;

			// A tab restarted before its first message: its session has no file yet.
			const restarted = waitForReady(sidecar);
			sidecar.restart(undefined, undefined, { fresh: true });
			await restarted;

			const launch: unknown = JSON.parse(await fs.readFile(logPath, "utf8"));
			expect(launch).toEqual(["--mode", "rpc-ui", "--no-auto-resume"]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("configures v2 sidecars with the GUI event filter", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-filter-"));
		const commandLog = path.join(tempDir, "commands.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nimport * as fs from "node:fs";\nimport { createInterface } from "node:readline";\nconst commands: unknown[] = [];\nconst rl = createInterface({ input: process.stdin });\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 2, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 }) + "\\n");\nrl.on("line", line => {\n\tconst command = JSON.parse(line) as { id?: string; type: string; events?: string[] | null };\n\tcommands.push(command);\n\tfs.writeFileSync(${JSON.stringify(commandLog)}, JSON.stringify(commands));\n\tprocess.stdout.write(JSON.stringify({ type: "response", id: command.id, command: command.type, success: true, data: {} }) + "\\n");\n});\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		try {
			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;
			await expect
				.poll(
					async () => {
						try {
							return JSON.parse(await fs.readFile(commandLog, "utf8")) as Array<{
								type: string;
								events?: string[] | null;
							}>;
						} catch {
							return [];
						}
					},
					{ timeout: 5_000, interval: 25 },
				)
				.toHaveLength(4);

			const commands = JSON.parse(await fs.readFile(commandLog, "utf8")) as Array<{
				type: string;
				events?: string[] | null;
				messageUpdates?: string;
			}>;
			expect(commands.map(command => command.type)).toEqual([
				"set_ask_dialog",
				"negotiate_protocol",
				"set_event_filter",
				"terminal_configure",
			]);
			expect(commands[2]?.events).toContain("message_update");
			expect(commands[0]).toMatchObject({ enabled: true, form: true });
			// Full snapshots per token stall the main process (gui#19).
			expect(commands[2]?.messageUpdates).toBe("delta");
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("spawns a chat sidecar with --chat in the code-controlled argv", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-chat-"));
		const logPath = path.join(tempDir, "argv.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nimport * as fs from "node:fs/promises";\nawait fs.writeFile(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");\nprocess.stdin.resume();\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir, kind: "chat" });
		try {
			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;

			const launch: unknown = JSON.parse(await fs.readFile(logPath, "utf8"));
			expect(launch).toEqual(["--mode", "rpc-ui", "--chat"]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("forces a freshly created tab to bypass the CLI auto-resume setting", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-fresh-"));
		const logPath = path.join(tempDir, "argv.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nimport * as fs from "node:fs/promises";\nawait fs.writeFile(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");\nprocess.stdin.resume();\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir, fresh: true });
		try {
			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;

			const launch: unknown = JSON.parse(await fs.readFile(logPath, "utf8"));
			expect(launch).toEqual(["--mode", "rpc-ui", "--no-auto-resume"]);

			const restarted = waitForReady(sidecar);
			sidecar.restart();
			await restarted;
			const restartLaunch: unknown = JSON.parse(await fs.readFile(logPath, "utf8"));
			expect(restartLaunch).toEqual(["--mode", "rpc-ui"]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("routes prompt results, settled state, and text-mode command output as dedicated frames", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-output-"));
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");\nprocess.stdout.write(JSON.stringify({ type: "prompt_result", id: "local-command", agentInvoked: false }) + "\\n");\nprocess.stdout.write(JSON.stringify({ type: "session_settled" }) + "\\n");\nprocess.stdout.write(JSON.stringify({ type: "command_output", text: "Enabled models" }) + "\\n");\nprocess.stdin.resume();\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		const received = Promise.withResolvers<CommandOutputFrame>();
		sidecar.once("commandOutput", frame => received.resolve(frame as CommandOutputFrame));
		const promptResult = Promise.withResolvers<PromptResultFrame>();
		sidecar.once("promptResult", frame => promptResult.resolve(frame as PromptResultFrame));
		const settled = Promise.withResolvers<SessionSettledFrame>();
		sidecar.once("sessionSettled", frame => settled.resolve(frame as SessionSettledFrame));
		try {
			sidecar.start();
			expect(await Promise.all([promptResult.promise, settled.promise, received.promise])).toEqual([
				{ type: "prompt_result", id: "local-command", agentInvoked: false },
				{ type: "session_settled" },
				{ type: "command_output", text: "Enabled models" },
			]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("appends the workspace launch profile flags at spawn, denylist-proof", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-profile-"));
		const fakeHome = path.join(tempDir, "home");
		const workspaceCwd = path.join(tempDir, "workspace");
		await fs.mkdir(fakeHome, { recursive: true });
		await fs.mkdir(workspaceCwd, { recursive: true });
		const logPath = path.join(tempDir, "argv.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nimport * as fs from "node:fs/promises";\nawait fs.writeFile(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");\nprocess.stdin.resume();\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		// electron-store/conf resolves its prefs path from os.homedir() per
		// construction, so a redirected HOME lands the store inside tempDir.
		// Discover the exact path through the same stack rather than hardcoding
		// conf internals, then seed the workspace profile into it.
		const originalHome = process.env.HOME;
		process.env.HOME = fakeHome;
		const sidecar = new SidecarManager({ binaryPath, cwd: workspaceCwd });
		try {
			// Same options as the loader; a variable sidesteps the excess-property
			// check on electron-store's Options type (projectName reaches conf).
			const storeOptions = { name: "prefs", projectName: "omp-gui" };
			const probe = new Store(storeOptions);
			await fs.mkdir(path.dirname(probe.path), { recursive: true });
			await fs.writeFile(
				probe.path,
				JSON.stringify({
					launchProfiles: {
						[workspaceCwd]: {
							appendSystemPrompt: "GUI injected",
							noRules: true,
							addDirs: ["/data/extra"],
							tools: ["read", "bash"],
							// Smuggled keys that could reach code-controlled flags —
							// parseLaunchProfile drops them before the mapping.
							"--session": "hijack",
							session: "hijack",
						},
					},
				}),
			);

			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;

			const launch: unknown = JSON.parse(await fs.readFile(logPath, "utf8"));
			expect(launch).toEqual([
				"--mode",
				"rpc-ui",
				"--append-system-prompt",
				"GUI injected",
				"--no-rules",
				"--add-dir",
				"/data/extra",
				"--tools",
				"read,bash",
			]);
		} finally {
			process.env.HOME = originalHome;
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("adoptCwd re-roots the reported cwd and plain restarts spawn there", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-adopt-"));
		// realpath: the spawned process's process.cwd() resolves /var symlinks.
		const adoptedCwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-adopted-")));
		const logPath = path.join(tempDir, "spawn.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nimport * as fs from "node:fs/promises";\nawait fs.writeFile(${JSON.stringify(logPath)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");\nprocess.stdin.resume();\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		try {
			// Same-cwd adoption is a no-op; a new cwd moves the reported cwd.
			expect(sidecar.adoptCwd(tempDir)).toBe(false);
			expect(sidecar.adoptCwd(adoptedCwd)).toBe(true);
			expect(sidecar.cwd).toBe(adoptedCwd);

			// A plain restart (crash recovery, manual session resume) respawns in
			// the ADOPTED cwd — the session's workspace, not the stale spawn cwd.
			const ready = waitForReady(sidecar);
			sidecar.restart();
			await ready;

			const spawn = JSON.parse(await fs.readFile(logPath, "utf8")) as { cwd: string };
			expect(spawn.cwd).toBe(adoptedCwd);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
			await fs.rm(adoptedCwd, { recursive: true, force: true });
		}
	});

	it("keeps a boot-crashing sidecar in the restart loop instead of a false ready", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-boot-crash-"));
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		// Advertises protocol v2 and never answers `negotiate_protocol`, then dies:
		// teardown rejects the pending negotiation on a generation that is already
		// gone, which is what used to report "ready" and zero the restart counter.
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 2, supportedProtocolVersions: [2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 }) + "\\n");\nsetTimeout(() => process.exit(3), 120);\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const statuses: SidecarStatusPayload[] = [];
		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		sidecar.on("status", payload => statuses.push(payload));
		try {
			sidecar.start();
			await expect
				.poll(() => statuses.some(payload => payload.status === "restarting"), { timeout: 9_000, interval: 50 })
				.toBe(true);
			// The rejected negotiation settles as a microtask after the status push.
			await delay(20);

			expect(statuses.at(-1)).toMatchObject({
				status: "restarting",
				restart: { attempt: 1, maxAttempts: 3 },
			});
			expect(statuses.filter(payload => payload.status === "ready")).toEqual([]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("keeps proxies the agent can't use out of its process, whichever env layer they came from", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-proxy-"));
		const envPath = path.join(tempDir, "env.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(envPath)}, JSON.stringify(process.env));\nawait Bun.sleep(60_000);\n`,
		);
		await fs.chmod(binaryPath, 0o755);
		vi.stubEnv("HTTP_PROXY", "socks5://127.0.0.1:1085");

		const sidecar = new SidecarManager({
			binaryPath,
			cwd: tempDir,
			proxyEnv: async () => ({ HTTPS_PROXY: "http://127.0.0.1:7890", ALL_PROXY: "socks5h://127.0.0.1:1085" }),
			shellEnv: async () => ({ PI_PROXY_ANTHROPIC: "socks5://127.0.0.1:1085" }),
		});
		const readEnv = async (): Promise<Record<string, string> | null> => {
			try {
				return JSON.parse(await fs.readFile(envPath, "utf8"));
			} catch {
				return null;
			}
		};
		try {
			sidecar.start();
			await expect.poll(readEnv, { timeout: 9_000, interval: 50 }).not.toBeNull();
			const env = await readEnv();
			expect(env?.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
			expect(env?.HTTP_PROXY).toBeUndefined();
			expect(env?.ALL_PROXY).toBeUndefined();
			expect(env?.PI_PROXY_ANTHROPIC).toBeUndefined();
			expect(env?.PI_NOTIFICATIONS).toBe("off");
		} finally {
			vi.unstubAllEnvs();
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("drops a spawn whose env resolution was superseded by a restart", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-superseded-"));
		const pidPath = path.join(tempDir, "pids.txt");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nimport * as fs from "node:fs/promises";\nawait fs.appendFile(${JSON.stringify(pidPath)}, String(process.pid) + "\\n");\nprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");\nprocess.stdin.resume();\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({
			binaryPath,
			cwd: tempDir,
			proxyEnv: async () => {
				await delay(200);
				return {};
			},
		});
		const readPids = async (): Promise<string[]> => {
			try {
				return (await fs.readFile(pidPath, "utf8")).trim().split("\n").filter(Boolean);
			} catch {
				return [];
			}
		};
		try {
			sidecar.start();
			// Inside the first env window: restart() has no child to kill yet, so
			// without the guard both pending resolutions would spawn.
			await delay(50);
			sidecar.restart();
			await expect.poll(readPids, { timeout: 9_000, interval: 50 }).toHaveLength(1);
			// Both resolutions are 50ms apart, so a superseded spawn that was going
			// to happen has long since written its pid by now.
			await delay(1_000);
			expect(await readPids()).toHaveLength(1);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("surfaces a reinstall instruction, not a build instruction, when the packaged binary is missing", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-nobin-packaged-"));
		const statuses: SidecarStatusPayload[] = [];
		const sidecar = new SidecarManager({ binaryPath: "", cwd: tempDir, packaged: true });
		sidecar.on("status", payload => statuses.push(payload));
		try {
			sidecar.start();
			expect(statuses[0]).toMatchObject({ status: "error" });
			expect(statuses[0].message).toContain("Reinstall");
			// A packaged user has no source checkout — sending them to build:omp
			// is an instruction they cannot follow.
			expect(statuses[0].message).not.toContain("build:omp");
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps the build instruction for a dev tree with no sidecar binary", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-nobin-dev-"));
		const statuses: SidecarStatusPayload[] = [];
		const sidecar = new SidecarManager({ binaryPath: "", cwd: tempDir });
		sidecar.on("status", payload => statuses.push(payload));
		try {
			sidecar.start();
			expect(statuses[0]).toMatchObject({ status: "error" });
			expect(statuses[0].message).toContain("build:omp");
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it.each(["directory", "empty file", "removed file"])(
		"reports an incomplete packaged installation without retrying a %s sidecar",
		async invalidSidecar => {
			const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-incomplete-"));
			const binaryPath = path.join(tempDir, "omp");
			if (invalidSidecar === "directory") await fs.mkdir(binaryPath);
			if (invalidSidecar === "empty file") await fs.writeFile(binaryPath, "", { mode: 0o755 });
			const statuses: SidecarStatusPayload[] = [];
			const sidecar = new SidecarManager({ binaryPath, cwd: tempDir, packaged: true });
			sidecar.on("status", payload => statuses.push(payload));
			try {
				sidecar.start();
				expect(statuses.map(payload => payload.status)).toEqual(["starting", "error"]);
				expect(statuses.at(-1)?.message).toContain("Reinstall");
			} finally {
				sidecar.dispose();
				await fs.rm(tempDir, { recursive: true, force: true });
			}
		},
	);

	it("names the missing packaged binary by path", () => {
		expect(missingSidecarMessage(true, "/Applications/omp.app/Contents/Resources")).toContain(
			path.join("/Applications/omp.app/Contents/Resources", "omp"),
		);
	});

	it("resumes on the default model when the saved session model cannot be restored at boot", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-model-"));
		const logPath = path.join(tempDir, "argv.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		const sessionPath = path.join(tempDir, "session.jsonl");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'import * as fs from "node:fs/promises";',
				"const argv = process.argv.slice(2);",
				'if (!argv.includes("--model")) {',
				'\tprocess.stderr.write("error: Could not restore model gone/model-x\\n      at createAgentSession (omp)\\n");',
				"\tprocess.exit(1);",
				"}",
				`await fs.writeFile(${JSON.stringify(logPath)}, JSON.stringify(argv));`,
				'process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");',
				"process.stdin.resume();",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const reportFailure = vi.fn();
		const statuses: SidecarStatusPayload[] = [];
		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir, reportFailure });
		sidecar.on("status", payload => statuses.push(payload));
		try {
			const firstReady = waitForReady(sidecar);
			sidecar.start();
			await firstReady;

			const restarted = waitForReady(sidecar);
			sidecar.restart(undefined, sessionPath);
			await restarted;

			const launch: unknown = JSON.parse(await fs.readFile(logPath, "utf8"));
			expect(launch).toEqual(["--mode", "rpc-ui", "--session", sessionPath, "--model", "@default"]);
			const ready = statuses.filter(payload => payload.status === "ready");
			expect(ready.at(-1)?.modelFallback).toBe("gone/model-x");
			// A recoverable boot failure is not a crash: no restart backoff, no crash report.
			expect(statuses.some(payload => payload.status === "restarting")).toBe(false);
			expect(reportFailure).not.toHaveBeenCalled();
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("falls back to the crash loop when the default-model respawn fails the same way", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-model-loop-"));
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nprocess.stderr.write("error: Could not restore model gone/model-x\\n");\nprocess.exit(1);\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const statuses: SidecarStatusPayload[] = [];
		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		sidecar.on("status", payload => statuses.push(payload));
		try {
			sidecar.start();
			await expect
				.poll(() => statuses.some(payload => payload.status === "restarting"), { timeout: 9_000, interval: 50 })
				.toBe(true);
			expect(statuses.find(payload => payload.status === "restarting")?.message).toContain(
				"Could not restore model gone/model-x",
			);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("carries the crashed spawn's stderr into the restart reason and the crash report", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-stderr-"));
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			`#!/usr/bin/env bun\nprocess.stderr.write("\\x1b[31mdyld: Library not loaded: pi_natives\\x1b[39m\\n  Referenced by: omp\\n");\nsetTimeout(() => process.exit(4), 120);\n`,
		);
		await fs.chmod(binaryPath, 0o755);

		const reportFailure = vi.fn();
		const statuses: SidecarStatusPayload[] = [];
		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir, reportFailure });
		sidecar.on("status", payload => statuses.push(payload));
		try {
			sidecar.start();
			await expect
				.poll(() => statuses.some(payload => payload.status === "restarting"), { timeout: 9_000, interval: 50 })
				.toBe(true);

			const reason = statuses[statuses.length - 1].message ?? "";
			expect(reason).toContain("Exit code 4");
			expect(reason).toContain("dyld: Library not loaded: pi_natives");
			// Stack-ish continuation lines stay out of the one-line reason.
			expect(reason).not.toContain("Referenced by");
			// The reason is shown as plain text; omp's color codes stay in the raw report.
			expect(reason).not.toContain("\x1b");

			const report = reportFailure.mock.calls[0]?.[0] as SidecarFailureReport;
			expect(report).toMatchObject({ attempt: 1, maxAttempts: 3, cwd: tempDir });
			expect(report.stderr).toEqual([
				"\x1b[31mdyld: Library not loaded: pi_natives\x1b[39m",
				"  Referenced by: omp",
			]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 15_000);
});

describe("SidecarManager warm spare", () => {
	it("switches the booted spare onto the session and replays the prompt it held, without respawning", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-spare-"));
		const fake = await writeSwitchingSidecar(tempDir, "ok");
		const sessionPath = path.join(tempDir, "session.jsonl");
		const sidecar = new SidecarManager({ binaryPath: fake.binaryPath, cwd: tempDir, fresh: true });
		const statuses: SidecarStatus[] = [];
		const prompts: string[] = [];
		sidecar.on("status", ({ status }: SidecarStatusPayload) => statuses.push(status));
		sidecar.on("extensionUi", (request: { id: string }) => prompts.push(request.id));
		try {
			const booted = waitForReady(sidecar);
			sidecar.prewarm();
			await booted;
			await delay(100);
			// No tab owns the spare yet: a prompt shown now would have no window.
			expect(prompts).toEqual([]);

			statuses.length = 0;
			const adopted = waitForReady(sidecar);
			sidecar.adopt(sessionPath);
			await adopted;

			expect(statuses).toEqual(["starting", "ready"]);
			expect(prompts).toEqual(["boot-prompt"]);
			expect(await fake.spawns()).toEqual([["--mode", "rpc-ui", "--no-auto-resume"]]);
			expect((await fake.commands()).map(command => command.type)).toEqual(["set_ask_dialog", "switch_session"]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("binds the session once a spare adopted mid-boot is ready, without respawning", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-spare-boot-"));
		const fake = await writeSwitchingSidecar(tempDir, "ok", 400);
		const sessionPath = path.join(tempDir, "session.jsonl");
		const sidecar = new SidecarManager({ binaryPath: fake.binaryPath, cwd: tempDir, fresh: true });
		const statuses: SidecarStatus[] = [];
		const prompts: string[] = [];
		sidecar.on("status", ({ status }: SidecarStatusPayload) => statuses.push(status));
		sidecar.on("extensionUi", (request: { id: string }) => prompts.push(request.id));
		try {
			const ready = waitForReady(sidecar);
			sidecar.prewarm();
			sidecar.adopt(sessionPath);
			await ready;
			await delay(300);

			// The boot's own ready is not the tab's: the session is not open yet.
			expect(statuses.filter(status => status === "ready")).toHaveLength(1);
			expect(await fake.spawns()).toEqual([["--mode", "rpc-ui", "--no-auto-resume"]]);
			expect(await fake.commands()).toEqual([
				expect.objectContaining({ type: "set_ask_dialog", enabled: true, form: true }),
				expect.objectContaining({ type: "switch_session", sessionPath }),
			]);
			expect(prompts).toEqual(["boot-prompt"]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("reopens on the spare's own model when the saved session model cannot be restored", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-spare-model-"));
		const fake = await writeSwitchingSidecar(tempDir, "model");
		const sessionPath = path.join(tempDir, "session.jsonl");
		const sidecar = new SidecarManager({ binaryPath: fake.binaryPath, cwd: tempDir, fresh: true });
		const statuses: SidecarStatusPayload[] = [];
		sidecar.on("status", (payload: SidecarStatusPayload) => statuses.push(payload));
		try {
			const booted = waitForReady(sidecar);
			sidecar.prewarm();
			await booted;
			const adopted = waitForReady(sidecar);
			sidecar.adopt(sessionPath);
			await adopted;

			// The renderer's "opened on the default model" notice keys off this.
			expect(statuses.at(-1)).toMatchObject({ status: "ready", modelFallback: "gone/model-x" });
			const switches = (await fake.commands()).filter(command => command.type === "switch_session");
			expect(switches.at(-1)).toMatchObject({ sessionPath, provider: "local", modelId: "default-model" });
			expect(await fake.spawns()).toHaveLength(1);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("falls back to a cold --session start when the agent declines the switch", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-spare-cancel-"));
		const fake = await writeSwitchingSidecar(tempDir, "cancel");
		const sessionPath = path.join(tempDir, "session.jsonl");
		const sidecar = new SidecarManager({ binaryPath: fake.binaryPath, cwd: tempDir, fresh: true });
		try {
			const booted = waitForReady(sidecar);
			sidecar.prewarm();
			await booted;
			const reopened = waitForReady(sidecar);
			sidecar.adopt(sessionPath);
			await reopened;

			expect(await fake.spawns()).toEqual([
				["--mode", "rpc-ui", "--no-auto-resume"],
				["--mode", "rpc-ui", "--session", sessionPath],
			]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("flushes batched events synchronously before emitting prompt_result", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-flush-"));
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'import { createInterface } from "node:readline";',
				'const out = (frame: object) => process.stdout.write(JSON.stringify(frame) + "\\n");',
				'out({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });',
				'createInterface({ input: process.stdin }).on("line", line => {',
				"\tconst command = JSON.parse(line);",
				'\tif (command.type !== "prompt") return reply();',
				'\tout({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Fast reply" }] } });',
				'\tout({ type: "agent_end", messages: [] });',
				'\tout({ type: "prompt_result", id: command.id, status: "completed" });',
				"\tfunction reply() {",
				'\t\tout({ type: "response", id: command.id, command: command.type, success: true, data: {} });',
				"\t}",
				"});",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		const order: string[] = [];
		const finished = Promise.withResolvers<void>();
		sidecar.on("events", (batch: Array<{ type: string }>) => {
			order.push(`events:${batch.map(e => e.type).join(",")}`);
		});
		sidecar.on("frame", frame => {
			if (frame.type === "prompt_result") {
				order.push("frame:prompt_result");
				finished.resolve();
			}
		});
		try {
			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;
			sidecar.rpcClient!.fire({ type: "prompt", message: "ping" });
			await finished.promise;

			expect(order).toEqual(["events:message_end,agent_end", "frame:prompt_result"]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("asks the agent for advisor and configuration-warning events and passes them on", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-advisors-"));
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'import { createInterface } from "node:readline";',
				'const out = (frame: object) => process.stdout.write(JSON.stringify(frame) + "\\n");',
				'out({ type: "ready", protocolVersion: 2, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 });',
				'createInterface({ input: process.stdin }).on("line", line => {',
				"\tconst command = JSON.parse(line);",
				'\tout({ type: "response", id: command.id, command: command.type, success: true, data: {} });',
				'\tif (command.type !== "set_event_filter") return;',
				"\t// Like the agent, send only what the filter asked for.",
				'\tfor (const event of [{ type: "advisor_catchup_start", advisors: ["Ada"] }, { type: "advisor_catchup_end" }, { type: "advisor_yielded" }, { type: "advisor_cost_changed" }, { type: "config_warnings_changed" }, { type: "turn_end" }])',
				"\t\tif (command.events.includes(event.type)) out(event);",
				"});",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		const events: Array<{ type: string }> = [];
		const finished = Promise.withResolvers<void>();
		sidecar.on("events", (batch: Array<{ type: string }>) => {
			events.push(...batch);
			if (batch.some(event => event.type === "turn_end")) finished.resolve();
		});
		try {
			sidecar.start();
			await finished.promise;
			expect(events).toEqual([
				{ type: "advisor_catchup_start", advisors: ["Ada"] },
				{ type: "advisor_catchup_end" },
				{ type: "advisor_yielded" },
				{ type: "advisor_cost_changed" },
				{ type: "config_warnings_changed" },
				{ type: "turn_end" },
			]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("fails fast with a missing-workspace error when cwd does not exist (issue #97)", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-missing-cwd-"));
		const binaryPath = path.join(tempDir, "omp");
		await fs.writeFile(binaryPath, "#!/bin/sh\n", { mode: 0o755 });
		const missingCwd = path.join(tempDir, "renamed-away-project");
		const statuses: SidecarStatusPayload[] = [];
		const sidecar = new SidecarManager({ binaryPath, cwd: missingCwd });
		sidecar.on("status", payload => statuses.push(payload));
		try {
			sidecar.start();
			expect(statuses.map(payload => payload.status)).toEqual(["starting", "error"]);
			expect(statuses.at(-1)?.message).toContain("Workspace directory not found:");
			expect(statuses.at(-1)?.message).toContain(missingCwd);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("clears parked warm-spare frames on respawn after crash so extension_ui_request still delivers", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-spare-crash-"));
		const attemptPath = path.join(tempDir, "attempt.txt");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		const sessionPath = path.join(tempDir, "session.jsonl");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'import * as fs from "node:fs";',
				'import { createInterface } from "node:readline";',
				`const n = fs.existsSync(${JSON.stringify(attemptPath)}) ? Number(fs.readFileSync(${JSON.stringify(attemptPath)}, "utf8")) + 1 : 1;`,
				`fs.writeFileSync(${JSON.stringify(attemptPath)}, String(n));`,
				'const out = (frame: object) => process.stdout.write(JSON.stringify(frame) + "\\n");',
				"if (n === 1) {",
				"\t// Crash before ready while still adopted as a warm spare.",
				"\tsetTimeout(() => process.exit(2), 40);",
				"} else {",
				'\tout({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });',
				'\tout({ type: "extension_ui_request", id: "after-respawn", method: "confirm", title: "Confirm", message: "ok?" });',
				'\tcreateInterface({ input: process.stdin }).on("line", line => {',
				"\t\tconst cmd = JSON.parse(line);",
				'\t\tout({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} });',
				"\t});",
				"}",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir, fresh: true });
		const prompt = Promise.withResolvers<string>();
		sidecar.on("extensionUi", (req: { id: string }) => prompt.resolve(req.id));
		try {
			sidecar.prewarm();
			sidecar.adopt(sessionPath);
			expect(await prompt.promise).toBe("after-respawn");
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("forwards tool_stream_update and rpc_frame_error through the agent event channel", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-extra-events-"));
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'const out = (frame: object) => process.stdout.write(JSON.stringify(frame) + "\\n");',
				'out({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });',
				'out({ type: "tool_stream_update", toolCallId: "tc-1", delta: "chunk" });',
				'out({ type: "rpc_frame_error", code: "oversize", originalType: "message_update", bytes: 2048, limitBytes: 1024 });',
				'out({ type: "turn_end" });',
				"process.stdin.resume();",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir });
		const events: Array<{ type: string }> = [];
		const done = Promise.withResolvers<void>();
		sidecar.on("events", (batch: Array<{ type: string }>) => {
			events.push(...batch);
			if (batch.some(ev => ev.type === "turn_end")) done.resolve();
		});
		try {
			sidecar.start();
			await done.promise;
			expect(events.map(ev => ev.type)).toEqual(["tool_stream_update", "rpc_frame_error", "turn_end"]);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	});

	it("restarts a hung sidecar when the boot/ready watchdog expires", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-watchdog-"));
		const attemptPath = path.join(tempDir, "attempt.txt");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'import * as fs from "node:fs";',
				`const n = fs.existsSync(${JSON.stringify(attemptPath)}) ? Number(fs.readFileSync(${JSON.stringify(attemptPath)}, "utf8")) + 1 : 1;`,
				`fs.writeFileSync(${JSON.stringify(attemptPath)}, String(n));`,
				"if (n === 1) {",
				'\tprocess.stderr.write("loading slow plugin\\n");',
				"\tawait Bun.sleep(60_000);",
				"} else {",
				'\tprocess.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");',
				"\tprocess.stdin.resume();",
				"}",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const statuses: SidecarStatusPayload[] = [];
		const reportFailure = vi.fn();
		const sidecar = new SidecarManager({
			binaryPath,
			cwd: tempDir,
			readyTimeoutMs: 1_200,
			stopTimeoutMs: 200,
			reportFailure,
		});
		sidecar.on("status", payload => statuses.push(payload));
		try {
			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;

			const restarting = statuses.find(payload => payload.status === "restarting");
			expect(restarting?.message).toContain("Sidecar startup timed out");
			expect(restarting?.message).toContain("loading slow plugin");
			expect(reportFailure).toHaveBeenCalledTimes(1);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("clears the boot watchdog when a blocking startup extension_ui_request arrives", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-ui-boot-"));
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'const out = (frame: object) => process.stdout.write(JSON.stringify(frame) + "\\n");',
				'out({ type: "extension_ui_request", id: "trust-1", method: "confirm", title: "Trust workspace?", message: "Allow?" });',
				"await Bun.sleep(1_800);",
				'out({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] });',
				"process.stdin.resume();",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const statuses: SidecarStatusPayload[] = [];
		const uiRequests: string[] = [];
		const sidecar = new SidecarManager({
			binaryPath,
			cwd: tempDir,
			readyTimeoutMs: 1_200,
		});
		sidecar.on("status", payload => statuses.push(payload));
		sidecar.on("extensionUi", (req: { id: string }) => uiRequests.push(req.id));
		try {
			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;

			expect(uiRequests).toEqual(["trust-1"]);
			expect(statuses.some(payload => payload.status === "restarting")).toBe(false);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("retries negotiate_protocol once on timeout, always configures delta events & terminals, and retries failed set_ask_dialog", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-handshake-"));
		const commandLog = path.join(tempDir, "commands.json");
		const binaryPath = path.join(tempDir, "fake-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'import * as fs from "node:fs";',
				'import { createInterface } from "node:readline";',
				"const seen: Array<{ type: string; messageUpdates?: string }> = [];",
				"let askAttempts = 0;",
				"let negAttempts = 0;",
				'const out = (frame: object) => process.stdout.write(JSON.stringify(frame) + "\\n");',
				'createInterface({ input: process.stdin }).on("line", line => {',
				"\tconst cmd = JSON.parse(line) as { id?: string; type: string; messageUpdates?: string };",
				"\tseen.push({ type: cmd.type, messageUpdates: cmd.messageUpdates });",
				`\tfs.writeFileSync(${JSON.stringify(commandLog)}, JSON.stringify(seen));`,
				'\tif (cmd.type === "set_ask_dialog") {',
				"\t\taskAttempts++;",
				"\t\tif (askAttempts === 1) {",
				'\t\t\tout({ type: "response", id: cmd.id, command: cmd.type, success: false, error: "not ready yet" });',
				'\t\t\tout({ type: "ready", protocolVersion: 2, supportedProtocolVersions: [1, 2], maxFrameBytes: 1048576, maxReassembledFrameBytes: 67108864 });',
				"\t\t\treturn;",
				"\t\t}",
				"\t}",
				'\tif (cmd.type === "negotiate_protocol") {',
				"\t\tnegAttempts++;",
				"\t\t// Drop the first negotiate_protocol to simulate a transient timeout; reject the second too.",
				"\t\tif (negAttempts === 1) return;",
				'\t\tout({ type: "response", id: cmd.id, command: cmd.type, success: false, error: "transient" });',
				"\t\treturn;",
				"\t}",
				'\tout({ type: "response", id: cmd.id, command: cmd.type, success: true, data: {} });',
				"});",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({
			binaryPath,
			cwd: tempDir,
			handshakeTimeoutMs: 250,
		});
		try {
			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;

			await expect
				.poll(
					async () => {
						try {
							return (JSON.parse(await fs.readFile(commandLog, "utf8")) as Array<{ type: string }>).map(
								c => c.type,
							);
						} catch {
							return [];
						}
					},
					{ timeout: 5_000, interval: 25 },
				)
				.toEqual([
					"set_ask_dialog",
					"set_ask_dialog",
					"negotiate_protocol",
					"negotiate_protocol",
					"set_event_filter",
					"terminal_configure",
				]);

			const seen = JSON.parse(await fs.readFile(commandLog, "utf8")) as Array<{
				type: string;
				messageUpdates?: string;
			}>;
			expect(seen.find(c => c.type === "set_event_filter")?.messageUpdates).toBe("delta");
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 15_000);

	it("escalates kill() from SIGTERM to SIGKILL when a child ignores SIGTERM", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-sigkill-"));
		const binaryPath = path.join(tempDir, "stubborn-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'process.on("SIGTERM", () => {});',
				'process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1, supportedProtocolVersions: [1] }) + "\\n");',
				"setInterval(() => {}, 1_000);",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const sidecar = new SidecarManager({ binaryPath, cwd: tempDir, stopTimeoutMs: 250 });
		let pid: number | null = null;
		const isAlive = (targetPid: number): boolean => {
			try {
				process.kill(targetPid, 0);
				return true;
			} catch {
				return false;
			}
		};
		try {
			const ready = waitForReady(sidecar);
			sidecar.start();
			await ready;
			pid = sidecar.pid;
			expect(pid).not.toBeNull();
			expect(isAlive(pid!)).toBe(true);

			sidecar.kill();
			await expect.poll(() => isAlive(pid!), { timeout: 3_000, interval: 30 }).toBe(false);
		} finally {
			sidecar.dispose();
			if (pid && isAlive(pid)) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 10_000);

	it("P2-19: kill() during async env resolution increments #startSeq so resolving env never spawns a ghost child", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-kill-seq-"));
		const markerFile = path.join(tempDir, "spawned.txt");
		const binaryPath = path.join(tempDir, "marker-sidecar.ts");
		await fs.writeFile(
			binaryPath,
			[
				"#!/usr/bin/env bun",
				'import * as fs from "node:fs";',
				`fs.writeFileSync(${JSON.stringify(markerFile)}, "spawned");`,
				"setInterval(() => {}, 1_000);",
			].join("\n"),
		);
		await fs.chmod(binaryPath, 0o755);

		const envGate = Promise.withResolvers<Record<string, string>>();
		const sidecar = new SidecarManager({
			binaryPath,
			cwd: tempDir,
			proxyEnv: () => envGate.promise,
		});
		try {
			sidecar.start();
			// Kill BEFORE async env resolution settles -> must invalidate the in-flight startSeq!
			sidecar.kill();
			envGate.resolve({ HTTP_PROXY: "http://127.0.0.1:7890" });
			await new Promise(resolve => setTimeout(resolve, 250));
			expect(sidecar.pid).toBeNull();
			await expect(fs.stat(markerFile)).rejects.toThrow();
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 10_000);

	it("UX-B02: emits structured errorCode 'missing_workspace' when cwd does not exist and clears it on valid restart", async () => {
		const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gui-sidecar-missing-ws-"));
		const deletedCwd = path.join(tempDir, "deleted-repo");
		const events: Array<{ status: string; error?: string; errorCode?: string | null }> = [];
		const sidecar = new SidecarManager({
			binaryPath: process.execPath,
			cwd: deletedCwd,
		});
		sidecar.on("status", payload => {
			events.push({ status: payload.status, error: payload.error, errorCode: payload.errorCode });
		});
		try {
			sidecar.start();
			await expect.poll(() => sidecar.status, { timeout: 3_000, interval: 20 }).toBe("error");
			expect(sidecar.errorCode).toBe("missing_workspace");
			expect(events.at(-1)).toMatchObject({
				status: "error",
				errorCode: "missing_workspace",
			});

			// Restarting onto an existing directory clears errorCode immediately on the starting transition.
			sidecar.restart(tempDir);
			expect(sidecar.errorCode).toBeNull();
			expect(events.some(e => e.status === "starting" && e.errorCode == null)).toBe(true);
		} finally {
			sidecar.dispose();
			await fs.rm(tempDir, { recursive: true, force: true });
		}
	}, 10_000);
});
