import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type DockerExecCommand, LocalDockerManager } from "./docker-manager";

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

describe("LocalDockerManager (SB-P2-5)", () => {
	it("mints a fresh pairing code via BotStore.createPairingCode when host stays running unchanged", async () => {
		const userDataDir = await makeTempDir("omp-ldm-data-");
		const composeDir = await makeTempDir("omp-ldm-compose-");
		const composePath = path.join(composeDir, "compose.yml");
		await fs.writeFile(composePath, "services:\n  host: {}\n", "utf8");

		const calls: Array<{ file: string; args: readonly string[] }> = [];
		let running = true;

		const execCommand: DockerExecCommand = async (file, args) => {
			calls.push({ file, args });
			if (args[0] === "info") return { stdout: "ok\n", stderr: "" };
			if (args[0] === "image" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "context") return { stdout: "unix:///var/run/docker.sock\n", stderr: "" };
			if (args[0] === "network" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "compose" && args.includes("ps")) {
				return { stdout: running ? "cid-host-1\n" : "", stderr: "" };
			}
			if (args[0] === "inspect") {
				return { stdout: `${running ? "true" : "false"}|cid-host-1|2026-01-01T00:00:00Z\n`, stderr: "" };
			}
			if (args[0] === "compose" && args.includes("up")) {
				running = true;
				return { stdout: "", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("down")) {
				running = false;
				return { stdout: "", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("exec")) {
				return { stdout: "FRESH9999\n", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("logs")) {
				return { stdout: "[bot-host] ready; pairing code EXPIRED1\n", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		};

		const manager = new LocalDockerManager(userDataDir, composePath, { execCommand });
		const started = await manager.start();
		expect(started.running).toBe(true);
		expect(started.pairingCode).toBe("FRESH9999");

		const execMintCall = calls.find(c => c.args[0] === "compose" && c.args.includes("exec"));
		expect(execMintCall).toBeDefined();
		expect(execMintCall?.args.join(" ")).toContain("createPairingCode");

		// Immediate getStatus() keeps returning the freshly minted code instead of the expired log code.
		const statusWhileRunning = await manager.getStatus();
		expect(statusWhileRunning.pairingCode).toBe("FRESH9999");

		// Stopping clears the cached minted code.
		const stopped = await manager.stop();
		expect(stopped.running).toBe(false);
	});

	it("reads startup pairing code from logs when host container starts fresh, and falls back to minting if logs lack it", async () => {
		const userDataDir = await makeTempDir("omp-ldm-fresh-");
		const composeDir = await makeTempDir("omp-ldm-fresh-compose-");
		const composePath = path.join(composeDir, "compose.yml");
		await fs.writeFile(composePath, "services:\n  host: {}\n", "utf8");

		let running = false;
		let logOutput = "[bot-host] ready; pairing code NEWSTART1\n";
		const calls: Array<readonly string[]> = [];

		const execCommand: DockerExecCommand = async (_file, args) => {
			calls.push(args);
			if (args[0] === "info") return { stdout: "ok\n", stderr: "" };
			if (args[0] === "image" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "context") return { stdout: "unix:///var/run/docker.sock\n", stderr: "" };
			if (args[0] === "network" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "compose" && args.includes("ps")) {
				return { stdout: running ? "cid-new-2\n" : "", stderr: "" };
			}
			if (args[0] === "inspect") {
				return { stdout: `${running ? "true" : "false"}|cid-new-2|2026-01-02T00:00:00Z\n`, stderr: "" };
			}
			if (args[0] === "compose" && args.includes("up")) {
				running = true;
				return { stdout: "", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("exec")) {
				return { stdout: "FALLBACK77\n", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("logs")) {
				return { stdout: logOutput, stderr: "" };
			}
			return { stdout: "", stderr: "" };
		};

		const manager = new LocalDockerManager(userDataDir, composePath, { execCommand });
		const started = await manager.start();
		expect(started.pairingCode).toBe("NEWSTART1");
		expect(calls.some(a => a[0] === "compose" && a.includes("exec"))).toBe(false);

		// When a freshly started container has rotated/missing startup logs, start() falls back to minting.
		running = false;
		logOutput = "[bot-host] ready without code line\n";
		const manager2 = new LocalDockerManager(userDataDir, composePath, { execCommand, pollDelayMs: 5 });
		const startedFallback = await manager2.start();
		expect(startedFallback.pairingCode).toBe("FALLBACK77");
	});

	it("returns null pairingCode when stopped, rewrites [::1] proxy, coalesces concurrent starts, and throws if stop fails while still running", async () => {
		const userDataDir = await makeTempDir("omp-ldm-edge-");
		const composeDir = await makeTempDir("omp-ldm-edge-compose-");
		const composePath = path.join(composeDir, "compose.yml");
		await fs.writeFile(composePath, "services:\n  host: {}\n", "utf8");

		let running = false;
		let upCount = 0;
		let failDown = false;
		const upGate = Promise.withResolvers<void>();

		const execCommand: DockerExecCommand = async (_file, args) => {
			if (args[0] === "info") return { stdout: "ok\n", stderr: "" };
			if (args[0] === "image" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "context") return { stdout: "unix:///var/run/docker.sock\n", stderr: "" };
			if (args[0] === "network" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "compose" && args.includes("ps")) {
				return { stdout: running ? "cid-3\n" : "", stderr: "" };
			}
			if (args[0] === "inspect")
				return { stdout: `${running ? "true" : "false"}|cid-3|2026-01-03T00:00:00Z\n`, stderr: "" };
			if (args[0] === "compose" && args.includes("up")) {
				upCount += 1;
				await upGate.promise;
				running = true;
				return { stdout: "", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("down")) {
				if (failDown) throw new Error("docker daemon busy");
				running = false;
				return { stdout: "", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("logs")) {
				return { stdout: "[bot-host] ready; pairing code STALE123\n", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		};

		const manager = new LocalDockerManager(userDataDir, composePath, {
			execCommand,
			getProxyEnv: async () => ({ HTTP_PROXY: "http://[::1]:7890" }),
		});

		// Stopped container must NOT leak stale log pairing code.
		const stoppedStatus = await manager.getStatus();
		expect(stoppedStatus.running).toBe(false);
		expect(stoppedStatus.pairingCode).toBeNull();

		// Concurrent start() calls coalesce into a single compose up.
		const p1 = manager.start();
		const p2 = manager.start();
		upGate.resolve();
		const [r1, r2] = await Promise.all([p1, p2]);
		expect(upCount).toBe(1);
		expect(r1.running).toBe(true);
		expect(r2.running).toBe(true);

		// IPv6 loopback proxy [::1] was rewritten to host.docker.internal in override YAML.
		const overrideYaml = await fs.readFile(path.join(userDataDir, "local-bot-docker-override.yml"), "utf8");
		expect(overrideYaml).toContain("http://host.docker.internal:7890");
		expect(overrideYaml).not.toContain("[::1]");

		// stop() surfaces failure when container stays running.
		failDown = true;
		await expect(manager.stop()).rejects.toThrow(/docker daemon busy/);
	});

	it("always merges internal Docker/loopback NO_PROXY entries and scopes ps to the omp compose file (P0-16, P1-32)", async () => {
		const userDataDir = await makeTempDir("omp-ldm-noproxy-");
		const composeDir = await makeTempDir("omp-ldm-noproxy-compose-");
		const composePath = path.join(composeDir, "compose.yml");
		await fs.writeFile(composePath, "services:\n  host: {}\n", "utf8");

		const calls: Array<{ args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
		let running = false;
		const execCommand: DockerExecCommand = async (_file, args, opts) => {
			calls.push({ args, env: opts.env });
			if (args[0] === "info") return { stdout: "ok\n", stderr: "" };
			if (args[0] === "image" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "context") return { stdout: "unix:///var/run/docker.sock\n", stderr: "" };
			if (args[0] === "network" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			// If global `docker ps --filter label=com.docker.compose.service=host` were ever called, fail loudly!
			if (args[0] === "ps") {
				throw new Error("Global docker ps must not be used (P1-32)");
			}
			if (args[0] === "compose" && args.includes("ps")) {
				expect(args).toContain(composePath);
				return { stdout: running ? "cid-omp-host\n" : "", stderr: "" };
			}
			if (args[0] === "inspect") {
				return { stdout: `${running ? "true" : "false"}|cid-omp-host|2026-01-04T00:00:00Z\n`, stderr: "" };
			}
			if (args[0] === "compose" && args.includes("up")) {
				running = true;
				return { stdout: "", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("logs")) {
				return { stdout: "[bot-host] ready; pairing code PROXY42\n", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		};

		const manager = new LocalDockerManager(userDataDir, composePath, {
			execCommand,
			getProxyEnv: async () => ({
				HTTP_PROXY: "http://127.0.0.1:7890",
				ALL_PROXY: "socks5://127.0.0.1:1080",
				NO_PROXY: "corp.internal",
			}),
		});

		const before = await manager.getStatus();
		expect(before.running).toBe(false);

		const started = await manager.start();
		expect(started.running).toBe(true);
		expect(started.pairingCode).toBe("PROXY42");

		const overrideYaml = await fs.readFile(path.join(userDataDir, "local-bot-docker-override.yml"), "utf8");
		for (const requiredHost of [
			"corp.internal",
			"127.0.0.1",
			"127.0.0.0/8",
			"localhost",
			"::1",
			"host.docker.internal",
			"169.254.0.0/16",
			"metadata.google.internal",
			"omp-bot-host-supervisor",
			"supervisor",
			"host",
		]) {
			expect(overrideYaml).toContain(requiredHost);
		}
		expect(overrideYaml).toContain("http://host.docker.internal:7890");
		expect(overrideYaml).not.toContain("socks5");
		expect(overrideYaml).toContain("NO_PROXY:");
		expect(overrideYaml).toContain("no_proxy:");

		// Ensure exited container reported by `compose ps -q` does not read as running.
		const upCall = calls.find(c => c.args[0] === "compose" && c.args.includes("up"));
		expect(upCall?.env?.NO_PROXY).toContain("omp-bot-host-supervisor");
		expect(upCall?.env?.no_proxy).toContain("omp-bot-host-supervisor");
	});

	it("always creates and mounts /omp-seed read-write (never :ro) even when no initial seed files exist (#177 Bug #1)", async () => {
		const userDataDir = await makeTempDir("omp-ldm-rwseed-");
		const composeDir = await makeTempDir("omp-ldm-rwseed-compose-");
		const emptyAgentDir = await makeTempDir("omp-ldm-empty-agent-");
		const composePath = path.join(composeDir, "compose.yml");
		await fs.writeFile(composePath, "services:\n  host: {}\n", "utf8");

		const prevPiDir = process.env.PI_CODING_AGENT_DIR;
		const prevOmpDir = process.env.OMP_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = emptyAgentDir;
		process.env.OMP_CODING_AGENT_DIR = emptyAgentDir;
		cleanups.push(() => {
			if (prevPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prevPiDir;
			if (prevOmpDir === undefined) delete process.env.OMP_CODING_AGENT_DIR;
			else process.env.OMP_CODING_AGENT_DIR = prevOmpDir;
		});

		let running = false;
		const execCommand: DockerExecCommand = async (_file, args) => {
			if (args[0] === "info") return { stdout: "ok\n", stderr: "" };
			if (args[0] === "image" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "context") return { stdout: "unix:///var/run/docker.sock\n", stderr: "" };
			if (args[0] === "network" && args[1] === "inspect") return { stdout: "[]\n", stderr: "" };
			if (args[0] === "compose" && args.includes("ps")) {
				return { stdout: running ? "cid-omp-host\n" : "", stderr: "" };
			}
			if (args[0] === "inspect") {
				return { stdout: `${running ? "true" : "false"}|cid-omp-host|2027-01-02T00:00:00Z\n`, stderr: "" };
			}
			if (args[0] === "compose" && args.includes("up")) {
				running = true;
				return { stdout: "", stderr: "" };
			}
			if (args[0] === "compose" && args.includes("logs")) {
				return { stdout: "[bot-host] ready; pairing code RWSEED1\n", stderr: "" };
			}
			return { stdout: "", stderr: "" };
		};

		const manager = new LocalDockerManager(userDataDir, composePath, { execCommand });
		const started = await manager.start();
		expect(started.running).toBe(true);

		const seedDir = path.join(userDataDir, "agent-seed");
		expect((await fs.stat(seedDir)).isDirectory()).toBe(true);

		const overrideYaml = await fs.readFile(path.join(userDataDir, "local-bot-docker-override.yml"), "utf8");
		expect(overrideYaml).toContain('OMP_BOT_AGENT_SEED_DIR: "/omp-seed"');
		expect(overrideYaml).toContain(JSON.stringify(`${seedDir}:/omp-seed`));
		expect(overrideYaml).not.toContain("/omp-seed:ro");
	});
});
