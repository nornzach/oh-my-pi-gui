import { type ChildProcess, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteDeployProgress } from "../../shared/bot-protocol";
import { buildSshDeployArgs, parseSshTarget, SshBotDeployer, validateRemoteDeployRequest } from "./ssh-deployer";

class FakeChildProcess extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	killed = false;
	written = "";
	readonly writtenChunks: Buffer[] = [];

	constructor() {
		super();
		this.stdin.on("data", chunk => {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
			this.writtenChunks.push(buf);
			this.written += buf.toString("utf8");
		});
	}

	kill(): boolean {
		this.killed = true;
		queueMicrotask(() => this.emit("close", null, "SIGTERM"));
		return true;
	}
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

async function makeInstallerScript(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ssh-deployer-"));
	cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
	const scriptPath = path.join(dir, "install-bot-host.sh");
	await fs.writeFile(scriptPath, "#!/usr/bin/env bash\necho ok\n", "utf8");
	return scriptPath;
}

describe("SshBotDeployer", () => {
	it("rejects SSH option injection, invalid ports, invalid usernames, and missing key files", () => {
		expect(() => validateRemoteDeployRequest({ host: "-oProxyCommand=evil", username: "root" })).toThrow(
			/Invalid SSH host/,
		);
		expect(() => validateRemoteDeployRequest({ host: "example.com;rm -rf /", username: "root" })).toThrow(
			/Invalid SSH host/,
		);
		expect(() => validateRemoteDeployRequest({ host: "example.com", port: 70000, username: "root" })).toThrow(
			/SSH port/,
		);
		expect(() => validateRemoteDeployRequest({ host: "example.com", username: "-bad" })).toThrow(
			/Invalid SSH username/,
		);
		expect(() =>
			validateRemoteDeployRequest({
				host: "example.com",
				username: "ubuntu",
				identityFile: "/definitely/missing/id_ed25519",
			}),
		).toThrow(/SSH private key not found/);
	});

	it("builds safe SSH argument arrays with BatchMode and StrictHostKeyChecking=accept-new", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ssh-key-"));
		cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
		const keyPath = path.join(dir, "id_ed25519");
		await fs.writeFile(keyPath, "dummy", "utf8");

		const validated = validateRemoteDeployRequest({
			host: "203.0.113.10",
			port: 2222,
			username: "ubuntu",
			identityFile: keyPath,
			exposureMode: "cloudflare-tunnel",
			publicUrl: "https://bots.example.com/",
		});
		const args = buildSshDeployArgs(validated);
		expect(args).toContain("BatchMode=yes");
		expect(args).toContain("StrictHostKeyChecking=accept-new");
		expect(args).toContain("2222");
		expect(args).toContain(keyPath);
		expect(args).toContain("ubuntu@203.0.113.10");
		expect(args.at(-1)).toContain("'--mode' 'cloudflare-tunnel'");
		expect(args.at(-1)).toContain("'--public-url' 'https://bots.example.com'");
	});

	it("streams progress phases and extracts Cloudflare URL + 6-char pairing code", async () => {
		const scriptPath = await makeInstallerScript();
		const progress: RemoteDeployProgress[] = [];
		let capturedArgs: string[] = [];
		const fakeChild = new FakeChildProcess();

		const deployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			onProgress: p => progress.push(p),
			spawnProcess: (_cmd, args) => {
				capturedArgs = args;
				queueMicrotask(() => {
					fakeChild.stdout.write("[phase:checking-docker] Docker OK\n");
					fakeChild.stdout.write("[phase:pulling-images] Pulling ghcr.io images\n");
					fakeChild.stdout.write("[phase:starting-services] Starting containers\n");
					fakeChild.stdout.write("[phase:waiting-tunnel] Waiting for tunnel\n");
					fakeChild.stdout.write("OMP_BOT_HOST_URL=https://calm-fox.trycloudflare.com\n");
					fakeChild.stdout.write("OMP_BOT_PAIRING_CODE=AB12CD\n");
					fakeChild.stdout.write("[phase:done] Ready\n");
					fakeChild.stdout.end();
					fakeChild.emit("close", 0, null);
				});
				return fakeChild as unknown as ChildProcess;
			},
		});

		const result = await deployer.deploy({
			host: "198.51.100.7",
			username: "root",
			exposureMode: "cloudflare-tunnel",
		});

		expect(capturedArgs).toContain("root@198.51.100.7");
		expect(fakeChild.written).toContain("#!/usr/bin/env bash");
		expect(result).toEqual({
			hostUrl: "https://calm-fox.trycloudflare.com",
			pairingCode: "AB12CD",
			exposureMode: "cloudflare-tunnel",
		});
		expect(progress.map(p => p.phase)).toContain("checking-docker");
		expect(progress.map(p => p.phase)).toContain("pulling-images");
		expect(progress.at(-1)?.phase).toBe("done");
	});

	it("surfaces remote stderr failures and supports clean cancellation", async () => {
		const scriptPath = await makeInstallerScript();

		const failingDeployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			spawnProcess: () => {
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					child.stderr.write("[omp-bot-host] Docker is not installed.\n");
					child.emit("close", 1, null);
				});
				return child as unknown as ChildProcess;
			},
		});
		await expect(failingDeployer.deploy({ host: "198.51.100.8", username: "root" })).rejects.toThrow(
			/Docker is not installed/,
		);

		const hungChild = new FakeChildProcess();
		const spawned = Promise.withResolvers<void>();
		const cancellableDeployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			spawnProcess: () => {
				spawned.resolve();
				return hungChild as unknown as ChildProcess;
			},
		});
		const running = cancellableDeployer.deploy({ host: "198.51.100.9", username: "root" });
		await spawned.promise;
		cancellableDeployer.cancel();
		await expect(running).rejects.toThrow(/cancelled/i);
		expect(hungChild.killed).toBe(true);
	});

	it("keeps Tailscale/direct SSH host address and never requires CLOUDFLARED_TUNNEL_TOKEN in compose templates", async () => {
		const scriptPath = await makeInstallerScript();
		const fakeChild = new FakeChildProcess();
		const deployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			spawnProcess: () => {
				queueMicrotask(() => {
					fakeChild.stdout.write("OMP_BOT_HOST_URL=http://192.168.1.50:8080\n");
					fakeChild.stdout.write("OMP_BOT_PAIRING_CODE=ZX98CV\n");
					fakeChild.stdout.write("[phase:done] Ready\n");
					fakeChild.stdout.end();
					fakeChild.emit("close", 0, null);
				});
				return fakeChild as unknown as ChildProcess;
			},
		});

		const result = await deployer.deploy({
			host: "100.90.162.47",
			username: "zach",
			exposureMode: "direct",
		});
		expect(result).toEqual({
			hostUrl: "http://100.90.162.47:8080",
			pairingCode: "ZX98CV",
			exposureMode: "direct",
		});

		const composePath = path.resolve(import.meta.dirname, "../bot-host/compose.yml");
		const installerPath = path.resolve(import.meta.dirname, "../../../scripts/install-bot-host.sh");
		const [composeYaml, installerSh] = await Promise.all([
			fs.readFile(composePath, "utf8"),
			fs.readFile(installerPath, "utf8"),
		]);
		expect(composeYaml).not.toContain("CLOUDFLARED_TUNNEL_TOKEN:?");
		expect(installerSh).not.toContain("CLOUDFLARED_TUNNEL_TOKEN:?");
	});

	it("parses structured remote preflight reports and classifies SSH / permission failures", async () => {
		const scriptPath = await makeInstallerScript();
		let capturedArgs: string[] = [];

		const okDeployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			spawnProcess: (_cmd, args) => {
				capturedArgs = args;
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					child.stdout.write("[phase:checking-docker] Running Docker environment preflight checks...\n");
					child.stdout.write(
						'OMP_BOT_PREFLIGHT_JSON={"ok":true,"exposureMode":"direct","summary":{"os":"Ubuntu 24.04","arch":"amd64","username":"zach","dockerVersion":"27.5.1","composeVersion":"2.32.0","diskFreeGb":42.5,"memoryGb":16,"existingStack":true,"tailscaleIp":"100.90.162.47"},"checks":[{"id":"os","status":"pass","title":"Host OS & Architecture","detail":"Ubuntu 24.04 (amd64)"},{"id":"docker","status":"pass","title":"Docker Engine & Compose v2","detail":"Docker 27.5.1 · Compose v2.32.0"}]}\n',
					);
					child.stdout.end();
					child.emit("close", 0, null);
				});
				return child as unknown as ChildProcess;
			},
		});

		const report = await okDeployer.preflight({
			host: "100.90.162.47",
			username: "zach",
			exposureMode: "direct",
			hostPort: 8088,
		});
		expect(capturedArgs.at(-1)).toContain("'--preflight-only'");
		expect(capturedArgs.at(-1)).toContain("'--bind' '0.0.0.0:8088'");
		expect(report.ok).toBe(true);
		expect(report.checks[0]).toMatchObject({ id: "ssh", status: "pass" });
		expect(report.summary.dockerVersion).toBe("27.5.1");
		expect(report.summary.tailscaleIp).toBe("100.90.162.47");

		const authFailDeployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			spawnProcess: () => {
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					child.stderr.write("zach@100.90.162.47: Permission denied (publickey).\n");
					child.emit("close", 255, null);
				});
				return child as unknown as ChildProcess;
			},
		});
		const authReport = await authFailDeployer.preflight({
			host: "100.90.162.47",
			username: "zach",
			exposureMode: "direct",
		});
		expect(authReport.ok).toBe(false);
		expect(authReport.checks[0]).toMatchObject({ id: "ssh", status: "fail" });
		expect(authReport.checks[0]?.remediation).toContain("authorized_keys");

		const windowsDeployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			spawnProcess: () => {
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					child.stderr.write("'bash' is not recognized as an internal or external command\n");
					child.emit("close", 1, null);
				});
				return child as unknown as ChildProcess;
			},
		});
		const winReport = await windowsDeployer.preflight({
			host: "10.0.0.5",
			username: "admin",
		});
		expect(winReport.ok).toBe(false);
		expect(winReport.checks[0]).toMatchObject({ id: "os", status: "fail" });
	});

	it("parses compact SSH targets and forwards native/docker backend flags", async () => {
		expect(parseSshTarget("ubuntu@203.0.113.10")).toEqual({
			username: "ubuntu",
			host: "203.0.113.10",
			port: 22,
		});
		expect(parseSshTarget("zach@mac-mini.local:2222")).toEqual({
			username: "zach",
			host: "mac-mini.local",
			port: 2222,
		});
		expect(parseSshTarget("ssh -p 2200 deploy@[2001:db8::1]")).toEqual({
			username: "deploy",
			host: "2001:db8::1",
			port: 2200,
		});
		expect(parseSshTarget("ssh -i ~/.ssh/id_ed25519 -p 2222 ubuntu@203.0.113.10")).toEqual({
			username: "ubuntu",
			host: "203.0.113.10",
			port: 2222,
			identityFile: "~/.ssh/id_ed25519",
		});
		expect(parseSshTarget("ssh -p2200 -l ops 10.0.0.8")).toEqual({
			username: "ops",
			host: "10.0.0.8",
			port: 2200,
		});
		expect(parseSshTarget("ssh://alice@mac.local:2222")).toEqual({
			username: "alice",
			host: "mac.local",
			port: 2222,
		});
		expect(parseSshTarget("10.0.0.5", "admin")).toEqual({
			username: "admin",
			host: "10.0.0.5",
			port: 22,
		});

		// Real Cloudflare Zero Trust base64 tokens with '+' and '/' must pass validation, as well as ::1 IPv6.
		const ipv6Validated = validateRemoteDeployRequest({
			host: "::1",
			username: "zach",
			tunnelToken: "eyJhIjoiMTIz+NDU2/zg5MCJ9==",
			exposureMode: "cloudflare-tunnel",
		});
		expect(ipv6Validated.host).toBe("::1");
		expect(ipv6Validated.tunnelToken).toContain("+");
		expect(ipv6Validated.tunnelToken).toContain("/");

		const validated = validateRemoteDeployRequest({
			host: "mac-mini.local",
			username: "zach",
			backend: "native",
			exposureMode: "direct",
		});
		const args = buildSshDeployArgs(validated);
		expect(args.at(-1)).toContain("'--backend' 'native'");

		const scriptPath = await makeInstallerScript();
		const deployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			spawnProcess: () => {
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					child.stdout.write("OMP_BOT_BACKEND=native\n");
					child.stdout.write("OMP_BOT_HOST_URL=http://100.64.0.9:8080\n");
					child.stdout.write("OMP_BOT_PAIRING_CODE=ZX98CV\n");
					child.emit("close", 0, null);
				});
				return child as unknown as ChildProcess;
			},
		});
		const result = await deployer.deploy({
			host: "100.64.0.9",
			username: "zach",
			backend: "native",
			exposureMode: "direct",
		});
		expect(result.backend).toBe("native");
		expect(result.pairingCode).toBe("ZX98CV");
	});

	it("blocks concurrent deploy calls during async setup and isolates late close of a cancelled deploy from a newer deploy", async () => {
		const scriptPath = await makeInstallerScript();
		const progress: RemoteDeployProgress[] = [];
		const children: FakeChildProcess[] = [];

		class DelayedCloseChild extends FakeChildProcess {
			override kill(): boolean {
				this.killed = true;
				return true;
			}
		}

		const deployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			onProgress: p => progress.push(p),
			spawnProcess: () => {
				const child = new DelayedCloseChild();
				children.push(child);
				return child as unknown as ChildProcess;
			},
		});

		const firstDeploy = deployer.deploy({
			host: "198.51.100.20",
			username: "root",
			syncAuth: false,
		});
		// Second deploy immediately before first finishes async fs.readFile MUST be rejected without spawning a 2nd child.
		await expect(
			deployer.deploy({
				host: "198.51.100.21",
				username: "root",
				syncAuth: false,
			}),
		).rejects.toThrow(/already in progress/i);

		await vi.waitFor(() => expect(children).toHaveLength(1));
		const child1 = children[0]!;

		// Cancel deploy #1 (DelayedCloseChild does not emit close immediately).
		deployer.cancel();
		expect(child1.killed).toBe(true);

		// Start deploy #2 while child1 has not closed yet.
		const secondDeploy = deployer.deploy({
			host: "198.51.100.22",
			username: "root",
			exposureMode: "direct",
			syncAuth: false,
		});
		await new Promise(resolve => setTimeout(resolve, 10));
		expect(children).toHaveLength(2);
		const child2 = children[1]!;

		// Late close of child1 must settle firstDeploy as cancelled WITHOUT breaking child2 or emitting error progress into deploy #2.
		const progressCountBeforeLateClose = progress.length;
		child1.emit("close", null, "SIGTERM");
		await expect(firstDeploy).rejects.toThrow(/cancelled/i);
		expect(progress.slice(progressCountBeforeLateClose)).toEqual([]);

		// Deploy #2 succeeds cleanly (and rewrites emitted [::1] loopback to SSH host).
		child2.stdout.write("OMP_BOT_HOST_URL=http://[::1]:8080\n");
		child2.stdout.write("OMP_BOT_PAIRING_CODE=AA22BB\n");
		child2.stdout.end();
		child2.emit("close", 0, null);
		const secondResult = await secondDeploy;
		expect(secondResult.hostUrl).toBe("http://198.51.100.22:8080");
		expect(secondResult.pairingCode).toBe("AA22BB");
	});

	it("terminates a prior in-flight preflight child when a newer preflight starts", async () => {
		const scriptPath = await makeInstallerScript();
		const spawned: FakeChildProcess[] = [];
		const deployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			spawnProcess: () => {
				const child = new FakeChildProcess();
				spawned.push(child);
				return child as unknown as ChildProcess;
			},
		});

		const first = deployer.preflight({ host: "198.51.100.30", username: "root" });
		await vi.waitFor(() => expect(spawned).toHaveLength(1));

		const second = deployer.preflight({ host: "198.51.100.31", username: "root" });
		await vi.waitFor(() => expect(spawned).toHaveLength(2));
		expect(spawned[0]!.killed).toBe(true);

		spawned[1]!.stdout.write('OMP_BOT_PREFLIGHT_JSON={"ok":true,"summary":{},"checks":[]}\n');
		spawned[1]!.stdout.end();
		spawned[1]!.emit("close", 0, null);

		const [res1, res2] = await Promise.all([first, second]);
		expect(res1.ok).toBe(false);
		expect(res2.ok).toBe(true);
	});

	it("collapses carriage-return progress chatter and surfaces [omp-bot-host] failure diagnostics cleanly", async () => {
		const scriptPath = await makeInstallerScript();
		const progress: RemoteDeployProgress[] = [];
		const deployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			onProgress: p => progress.push(p),
			spawnProcess: () => {
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					child.stderr.write(
						"Updating files:   1% (2/132)\rUpdating files:  50% (66/132)\rUpdating files: 100% (132/132), done.\n",
					);
					child.stderr.write("Created symlink /home/zach/.config/systemd/user/omp-bot-host.service.\n");
					child.stderr.write("[omp-bot-host] Timed out waiting for native Bot Host pairing code (port 8080).\n");
					child.stderr.write("[omp-bot-host] Port 8080 is already in use by: docker-proxy\n");
					child.stderr.end();
					child.emit("close", 1, null);
				});
				return child as unknown as ChildProcess;
			},
		});

		let caught: unknown;
		try {
			await deployer.deploy({ host: "198.51.100.40", username: "zach", syncAuth: false });
		} catch (err) {
			caught = err;
		}
		const message = caught instanceof Error ? caught.message : String(caught);
		expect(message).toContain("Timed out waiting for native Bot Host pairing code");
		expect(message).toContain("Port 8080 is already in use by: docker-proxy");
		expect(message).not.toContain("1% (2/132)");
		expect(message).not.toContain("Created symlink");
		expect(progress.some(p => p.message.includes("1% (2/132)"))).toBe(false);
	});

	it("syncs matching local sidecar over SSH (gzipped) before native deploy, skips when SHA matches, and skips cross-platform or docker", async () => {
		const scriptPath = await makeInstallerScript();
		const sidecarDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-local-sidecar-"));
		cleanups.push(() => fs.rm(sidecarDir, { recursive: true, force: true }));
		const sidecarPath = path.join(sidecarDir, "omp");
		const sidecarBytes = Buffer.from("fake-darwin-arm64-omp-binary-payload-".repeat(128));
		await fs.writeFile(sidecarPath, sidecarBytes, { mode: 0o755 });
		const expectedSha = createHash("sha256").update(sidecarBytes).digest("hex");

		// 1. Same platform/arch (darwin/arm64) + remote missing sidecar → probes, streams gzipped sidecar, then deploys.
		const spawnedCommands: string[] = [];
		let uploadedPayload = Buffer.alloc(0);
		const progress: RemoteDeployProgress[] = [];
		const deployer = new SshBotDeployer({
			installerScriptPath: scriptPath,
			localSidecarPath: sidecarPath,
			localPlatform: "darwin",
			localArch: "arm64",
			onProgress: p => progress.push(p),
			spawnProcess: (_cmd, args) => {
				const remoteCmd = args.at(-1) ?? "";
				spawnedCommands.push(remoteCmd);
				const child = new FakeChildProcess();
				if (remoteCmd.includes("OMP_SIDECAR_PROBE=")) {
					queueMicrotask(() => {
						child.stdout.write("OMP_SIDECAR_PROBE=Darwin|arm64|native||1\n");
						child.stdout.end();
						child.emit("close", 0, null);
					});
				} else if (remoteCmd.includes("omp.upload.$$")) {
					child.stdin.on("end", () => {
						uploadedPayload = Buffer.concat(child.writtenChunks);
						child.emit("close", 0, null);
					});
				} else {
					queueMicrotask(() => {
						child.stdout.write("OMP_BOT_BACKEND=native\n");
						child.stdout.write("OMP_BOT_HOST_URL=http://100.109.33.119:18780\n");
						child.stdout.write("OMP_BOT_PAIRING_CODE=MAC123\n");
						child.stdout.end();
						child.emit("close", 0, null);
					});
				}
				return child as unknown as ChildProcess;
			},
		});

		const res1 = await deployer.deploy({
			host: "100.109.33.119",
			username: "zach",
			backend: "native",
			exposureMode: "direct",
			syncAuth: false,
		});
		expect(res1.pairingCode).toBe("MAC123");
		expect(spawnedCommands).toHaveLength(3);
		expect(spawnedCommands[1]).toContain(expectedSha);
		expect(gunzipSync(uploadedPayload).equals(sidecarBytes)).toBe(true);
		expect(progress.some(p => p.message.includes("synced and verified"))).toBe(true);

		// 2. Remote already has matching SHA-256 → skips upload (only probe + deploy).
		const cmdsSkip: string[] = [];
		const deployerSkip = new SshBotDeployer({
			installerScriptPath: scriptPath,
			localSidecarPath: sidecarPath,
			localPlatform: "darwin",
			localArch: "arm64",
			spawnProcess: (_cmd, args) => {
				const remoteCmd = args.at(-1) ?? "";
				cmdsSkip.push(remoteCmd);
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					if (remoteCmd.includes("OMP_SIDECAR_PROBE=")) {
						child.stdout.write(`OMP_SIDECAR_PROBE=Darwin|arm64|native|${expectedSha}|1\n`);
					} else {
						child.stdout.write("OMP_BOT_BACKEND=native\n");
						child.stdout.write("OMP_BOT_HOST_URL=http://100.109.33.119:18780\n");
						child.stdout.write("OMP_BOT_PAIRING_CODE=MAC456\n");
					}
					child.stdout.end();
					child.emit("close", 0, null);
				});
				return child as unknown as ChildProcess;
			},
		});
		const res2 = await deployerSkip.deploy({
			host: "100.109.33.119",
			username: "zach",
			backend: "native",
			exposureMode: "direct",
			syncAuth: false,
		});
		expect(res2.pairingCode).toBe("MAC456");
		expect(cmdsSkip).toHaveLength(2);

		// 3. Cross-platform (darwin/arm64 → Linux/x86_64) skips upload (only probe + deploy).
		const cmdsCross: string[] = [];
		const deployerCross = new SshBotDeployer({
			installerScriptPath: scriptPath,
			localSidecarPath: sidecarPath,
			localPlatform: "darwin",
			localArch: "arm64",
			spawnProcess: (_cmd, args) => {
				const remoteCmd = args.at(-1) ?? "";
				cmdsCross.push(remoteCmd);
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					if (remoteCmd.includes("OMP_SIDECAR_PROBE=")) {
						child.stdout.write("OMP_SIDECAR_PROBE=Linux|x86_64|native||1\n");
					} else {
						child.stdout.write("OMP_BOT_BACKEND=native\n");
						child.stdout.write("OMP_BOT_HOST_URL=http://10.0.0.5:18780\n");
						child.stdout.write("OMP_BOT_PAIRING_CODE=LNX789\n");
					}
					child.stdout.end();
					child.emit("close", 0, null);
				});
				return child as unknown as ChildProcess;
			},
		});
		const res3 = await deployerCross.deploy({
			host: "10.0.0.5",
			username: "ubuntu",
			backend: "native",
			exposureMode: "direct",
			syncAuth: false,
		});
		expect(res3.pairingCode).toBe("LNX789");
		expect(cmdsCross).toHaveLength(2);

		// 4. Docker backend skips even the sidecar probe (1 command: deploy only).
		const cmdsDocker: string[] = [];
		const deployerDocker = new SshBotDeployer({
			installerScriptPath: scriptPath,
			localSidecarPath: sidecarPath,
			localPlatform: "darwin",
			localArch: "arm64",
			spawnProcess: (_cmd, args) => {
				cmdsDocker.push(args.at(-1) ?? "");
				const child = new FakeChildProcess();
				queueMicrotask(() => {
					child.stdout.write("OMP_BOT_BACKEND=docker\n");
					child.stdout.write("OMP_BOT_HOST_URL=http://10.0.0.6:18780\n");
					child.stdout.write("OMP_BOT_PAIRING_CODE=DCK111\n");
					child.stdout.end();
					child.emit("close", 0, null);
				});
				return child as unknown as ChildProcess;
			},
		});
		const res4 = await deployerDocker.deploy({
			host: "10.0.0.6",
			username: "ubuntu",
			backend: "docker",
			exposureMode: "direct",
			syncAuth: false,
		});
		expect(res4.pairingCode).toBe("DCK111");
		expect(cmdsDocker).toHaveLength(1);

		// 5. Upload failure falls back cleanly to installer script instead of aborting deployment.
		const cmdsFallback: string[] = [];
		const deployerFallback = new SshBotDeployer({
			installerScriptPath: scriptPath,
			localSidecarPath: sidecarPath,
			localPlatform: "darwin",
			localArch: "arm64",
			spawnProcess: (_cmd, args) => {
				const remoteCmd = args.at(-1) ?? "";
				cmdsFallback.push(remoteCmd);
				const child = new FakeChildProcess();
				if (remoteCmd.includes("OMP_SIDECAR_PROBE=")) {
					queueMicrotask(() => {
						child.stdout.write("OMP_SIDECAR_PROBE=Darwin|arm64|native||0\n");
						child.stdout.end();
						child.emit("close", 0, null);
					});
				} else if (remoteCmd.includes("omp.upload.$$")) {
					queueMicrotask(() => {
						child.stderr.write("No space left on device\n");
						child.emit("close", 1, null);
					});
				} else {
					queueMicrotask(() => {
						child.stdout.write("OMP_BOT_BACKEND=native\n");
						child.stdout.write("OMP_BOT_HOST_URL=http://100.109.33.119:18780\n");
						child.stdout.write("OMP_BOT_PAIRING_CODE=FBK222\n");
						child.stdout.end();
						child.emit("close", 0, null);
					});
				}
				return child as unknown as ChildProcess;
			},
		});
		const res5 = await deployerFallback.deploy({
			host: "100.109.33.119",
			username: "zach",
			backend: "native",
			exposureMode: "direct",
			syncAuth: false,
		});
		expect(res5.pairingCode).toBe("FBK222");
		expect(cmdsFallback).toHaveLength(3);
	});

	it("W2-13: normalizes CRLF installer scripts before piping to bash and blocks same-target overlapping deploys until cancelled child exits", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ssh-crlf-"));
		cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
		const crlfScriptPath = path.join(dir, "install-bot-host.sh");
		await fs.writeFile(crlfScriptPath, "#!/usr/bin/env bash\r\nset -euo pipefail\r\necho ok\r\n", "utf8");

		let preflightStdin = "";
		let deployStdin = "";
		const deployer = new SshBotDeployer({
			installerScriptPath: crlfScriptPath,
			spawnProcess: (_cmd, args) => {
				const child = new FakeChildProcess();
				const isPreflight = (args.at(-1) ?? "").includes("--preflight-only");
				const origWrite = child.stdin.write.bind(child.stdin);
				child.stdin.write = ((chunk: unknown, ...rest: unknown[]) => {
					const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
					if (isPreflight) preflightStdin += text;
					else deployStdin += text;
					return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
				}) as typeof child.stdin.write;
				queueMicrotask(() => {
					if (isPreflight) {
						child.stdout.write('OMP_BOT_PREFLIGHT_JSON={"ok":true,"summary":{},"checks":[]}\n');
					} else {
						child.stdout.write("OMP_BOT_HOST_URL=http://198.51.100.40:18780\nOMP_BOT_PAIRING_CODE=CRLF99\n");
					}
					child.stdout.end();
					child.emit("close", 0, null);
				});
				return child as unknown as ChildProcess;
			},
		});

		const pf = await deployer.preflight({ host: "198.51.100.40", username: "root" });
		expect(pf.ok).toBe(true);
		expect(preflightStdin).not.toContain("\r");
		expect(preflightStdin).toContain("set -euo pipefail\n");

		const res = await deployer.deploy({ host: "198.51.100.40", username: "root", syncAuth: false });
		expect(res.pairingCode).toBe("CRLF99");
		expect(deployStdin).not.toContain("\r");

		// Cancel race on the SAME target host must block overlap until the killed SSH child closes.
		class SlowCloseChild extends FakeChildProcess {
			override kill(): boolean {
				this.killed = true;
				return true;
			}
		}
		const sameHostChildren: SlowCloseChild[] = [];
		const sameHostDeployer = new SshBotDeployer({
			installerScriptPath: crlfScriptPath,
			spawnProcess: () => {
				const child = new SlowCloseChild();
				sameHostChildren.push(child);
				return child as unknown as ChildProcess;
			},
		});
		const run1 = sameHostDeployer.deploy({ host: "198.51.100.41", username: "root", syncAuth: false });
		await new Promise(resolve => setTimeout(resolve, 15));
		sameHostDeployer.cancel();
		expect(sameHostChildren[0]?.killed).toBe(true);

		await expect(
			sameHostDeployer.deploy({ host: "198.51.100.41", username: "root", syncAuth: false }),
		).rejects.toThrow(/still shutting down/i);

		sameHostChildren[0]!.emit("close", null, "SIGTERM");
		await expect(run1).rejects.toThrow(/cancelled/i);

		// Once the cancelled child closes, re-deploying to the same host succeeds cleanly.
		const run2 = sameHostDeployer.deploy({ host: "198.51.100.41", username: "root", syncAuth: false });
		await new Promise(resolve => setTimeout(resolve, 15));
		sameHostChildren[1]!.stdout.write("OMP_BOT_HOST_URL=http://198.51.100.41:18780\nOMP_BOT_PAIRING_CODE=RETRY1\n");
		sameHostChildren[1]!.stdout.end();
		sameHostChildren[1]!.emit("close", 0, null);
		expect((await run2).pairingCode).toBe("RETRY1");
	});

	it("P0-16, P1-26, P2-21: install-bot-host.sh & compose.yml enforce internal NO_PROXY, --noproxy '*' loopback probes, pre-overwrite CF_SAME_ORIGIN, and Native redeploy env preservation", async () => {
		const composePath = path.resolve(import.meta.dirname, "../bot-host/compose.yml");
		const installerPath = path.resolve(import.meta.dirname, "../../../scripts/install-bot-host.sh");
		const [composeYaml, installerSh] = await Promise.all([
			fs.readFile(composePath, "utf8"),
			fs.readFile(installerPath, "utf8"),
		]);

		// P0-16 + #148 #2b: compose.yml passes NO_PROXY & no_proxy with internal/loopback/host-gateway/IMDS hosts on both supervisor and host.
		expect(composeYaml).toContain(
			"127.0.0.1,127.0.0.0/8,localhost,::1,host.docker.internal,169.254.0.0/16,metadata.google.internal,omp-bot-host-supervisor,supervisor,host",
		);
		expect(composeYaml.match(/host\.docker\.internal:host-gateway/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
		expect(composeYaml.match(/NO_PROXY:/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
		expect(composeYaml.match(/no_proxy:/g)?.length ?? 0).toBeGreaterThanOrEqual(2);

		// P0-16: every loopback /health curl probe in install-bot-host.sh passes --noproxy '*'.
		const healthCurlLines = installerSh
			.split("\n")
			.filter(line => line.includes("curl ") && line.includes("/health"));
		expect(healthCurlLines.length).toBeGreaterThanOrEqual(5);
		for (const line of healthCurlLines) {
			expect(line).toContain("--noproxy '*'");
		}

		// P1-26: PREV_WAS_NAMED_TUNNEL is captured BEFORE mutating .tunnel.env, and CF_SAME_ORIGIN BEFORE overwriting run-tunnel.sh.
		const prevNamedIdx = installerSh.indexOf('PREV_WAS_NAMED_TUNNEL="0"');
		const rmTunnelEnvIdx = installerSh.indexOf('rm -f "$INSTALL_DIR/.tunnel.env"');
		expect(prevNamedIdx).toBeGreaterThan(-1);
		expect(rmTunnelEnvIdx).toBeGreaterThan(prevNamedIdx);

		const cfSameOriginIdx = installerSh.indexOf('CF_SAME_ORIGIN="0"');
		const writeRunTunnelIdx = installerSh.indexOf('cat > "$INSTALL_DIR/run-tunnel.sh"');
		expect(cfSameOriginIdx).toBeGreaterThan(-1);
		expect(writeRunTunnelIdx).toBeGreaterThan(cfSameOriginIdx);

		// P2-21: Native redeploy preserves proxy vars, OMP_BOT_TRUST_PROXY, OMP_BOT_RECOVERY_TOKEN, and prior port when --bind omitted.
		expect(installerSh).toContain("BIND_ADDR_EXPLICIT");
		expect(installerSh).toContain("OMP_BOT_TRUST_PROXY");
		expect(installerSh).toContain("OMP_BOT_RECOVERY_TOKEN");
		expect(installerSh).toContain("NATIVE_HTTP_PROXY");
		expect(installerSh).toContain("merge_no_proxy");

		// RT-09: read_env_file_var parses .env without sourcing/evaluating shell metacharacters.
		if (process.platform !== "win32") {
			const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rt09-env-"));
			cleanups.push(() => fs.rm(tmpDir, { recursive: true, force: true }));
			const envFile = path.join(tmpDir, ".env");
			const canary1 = path.join(tmpDir, "pwned1");
			const canary2 = path.join(tmpDir, "pwned2");
			const canary3 = path.join(tmpDir, "pwned3");
			await fs.writeFile(
				envFile,
				[
					"# comment",
					`HTTP_PROXY=http://u:p$(touch ${canary1})&x;touch ${canary2}@127.0.0.1:7890`,
					`OMP_BOT_RECOVERY_TOKEN="tok\\"$(touch ${canary3})\\\\end"`,
					"export OMP_BOT_PORT='9123'",
					"OMP_BOT_BIND=127.0.0.1:9123\r",
					"OMP_BOT_PORT_EXTRA=9999",
				].join("\n"),
				"utf8",
			);
			const fnMatch = /^read_env_file_var\(\) \{[\s\S]*?^\}/m.exec(installerSh);
			expect(fnMatch?.[0]).toBeTruthy();
			const runRead = (key: string) => {
				const res = spawnSync("bash", ["-c", `${fnMatch![0]}\nread_env_file_var "$1" "$2"`, "_", envFile, key], {
					encoding: "utf8",
				});
				expect(res.status).toBe(0);
				return res.stdout;
			};
			expect(runRead("HTTP_PROXY")).toBe(`http://u:p$(touch ${canary1})&x;touch ${canary2}@127.0.0.1:7890`);
			expect(runRead("OMP_BOT_RECOVERY_TOKEN")).toBe(`tok"$(touch ${canary3})\\end`);
			expect(runRead("OMP_BOT_PORT")).toBe("9123");
			expect(runRead("OMP_BOT_BIND")).toBe("127.0.0.1:9123");
			for (const canary of [canary1, canary2, canary3]) {
				await expect(fs.stat(canary)).rejects.toThrow();
			}
		}

		// Wave-4.5: install-bot-host.sh must never hardcode China-specific DNS/ISP/npm mirrors
		// and must default stub/Tailscale Docker DNS strictly to global resolvers (1.1.1.1,8.8.8.8).
		expect(installerSh).not.toMatch(
			/223\.5\.5\.5|223\.6\.6\.6|119\.29\.29\.29|114\.114\.114\.114|180\.76\.76\.76|alidns|aliyun|dnspod|npmmirror|taobao|daocloud|tsinghua|ustc|chinamobile|chinaunicom|chinatelecom/i,
		);
		expect(installerSh).toContain('PERSIST_OMP_BOT_DNS="1.1.1.1,8.8.8.8"');
		expect(installerSh).toMatch(/PERSIST_OMP_BOT_DNS="\$\{HOST_RESOLV_SERVER\},1\.1\.1\.1,8\.8\.8\.8"/);
		// #148 Findings #1, #2b, #4: extra_hosts on supervisor & host, host.docker.internal/IMDS in NO_PROXY,
		// Clash fake-ip 198.18.0.0/15 exclusion, lowercase proxy persistence, and OMP_BOT_DNS_CUSTOM upgrade guard.
		expect(installerSh.match(/host\.docker\.internal:host-gateway/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
		expect(installerSh).toContain("host.docker.internal,169.254.0.0/16,metadata.google.internal");
		expect(installerSh).toContain("198\\.(18|19)\\.");
		expect(installerSh).toContain("OMP_BOT_DNS_CUSTOM=");
		expect(installerSh).toContain("PERSIST_HTTPS_PROXY_LOWER=");
	});
});
