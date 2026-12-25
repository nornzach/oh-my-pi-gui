import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Subprocess } from "bun";

const DEFAULT_SIDECAR_RELEASE_BASE =
	process.env.OMP_BOT_SIDECAR_RELEASE_URL?.trim().replace(/\/+$/, "") ||
	"https://github.com/nornzach/oh-my-pi-gui/releases/download/sidecar-latest";
const DEFAULT_HEADLESS_IMAGE = process.env.OMP_BOT_HEADLESS_IMAGE?.trim() || "ghcr.io/nornzach/omp-bot-headless:latest";
const PROBE_TIMEOUT_MS = 10_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const DOCKER_TIMEOUT_MS = 180_000;

export interface EnsureNativeForkOmpOptions {
	currentBin: string;
	hostDir: string;
	platform?: NodeJS.Platform;
	arch?: string;
	probe?: (binPath: string) => Promise<boolean>;
	download?: (url: string, destPath: string) => Promise<boolean>;
	extractFromDocker?: (image: string, destPath: string) => Promise<boolean>;
}

export interface EnsureNativeForkOmpResult {
	binPath: string;
	upgraded: boolean;
	supportsConnectorRpc: boolean;
	source: "managed-bin" | "current-bin" | "macos-app" | "github-release" | "docker-image" | "fallback";
}

function sidecarAssetName(platform: NodeJS.Platform, arch: string): string | null {
	const osSlug = platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : null;
	if (!osSlug) return null;
	const archSlug =
		arch === "x64" || arch === "amd64" ? "amd64" : arch === "arm64" || arch === "aarch64" ? "arm64" : null;
	if (!archSlug) return null;
	return `omp-${osSlug}-${archSlug}`;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
	try {
		const st = await fs.stat(filePath);
		return st.isFile() && st.size > 0;
	} catch {
		return false;
	}
}

/**
 * Verify that `ompBin` supports our fork's GUI connector RPC commands (`get_mcp_servers`),
 * rejecting upstream npm `@oh-my-pi/pi-coding-agent` builds that return `Unknown command`.
 */
export async function probeOmpSupportsConnectorRpc(ompBin: string): Promise<boolean> {
	const trimmed = ompBin.trim();
	if (!trimmed) return false;
	let tempAgentDir: string | null = null;
	let proc: Subprocess<"pipe", "pipe", "ignore"> | null = null;
	let timer: NodeJS.Timeout | null = null;
	try {
		tempAgentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-probe-"));
		proc = Bun.spawn([trimmed, "--mode", "rpc", "--no-session", "--no-tools"], {
			stdin: "pipe",
			stdout: "pipe",
			stderr: "ignore",
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: tempAgentDir,
				OMP_CODING_AGENT_DIR: tempAgentDir,
			},
		});

		const stdin = proc.stdin;
		if (stdin && typeof stdin !== "number" && "write" in stdin) {
			stdin.write('{"id":"probe","type":"get_mcp_servers"}\n');
			stdin.end();
		}

		const stdout = proc.stdout;
		if (!stdout || typeof stdout === "number") return false;

		const deferred = Promise.withResolvers<boolean>();
		timer = setTimeout(() => {
			try {
				proc?.kill("SIGKILL");
			} catch {
				// ignore
			}
			deferred.resolve(false);
		}, PROBE_TIMEOUT_MS);

		void (async () => {
			const reader = stdout.getReader();
			const decoder = new TextDecoder();
			let buf = "";
			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					for (;;) {
						const nl = buf.indexOf("\n");
						if (nl < 0) break;
						const line = buf.slice(0, nl).trim();
						buf = buf.slice(nl + 1);
						if (!line.startsWith("{")) continue;
						try {
							const parsed = JSON.parse(line) as {
								id?: unknown;
								type?: unknown;
								success?: unknown;
								error?: unknown;
							};
							if (parsed.id === "probe" && parsed.type === "response") {
								const errText = typeof parsed.error === "string" ? parsed.error : "";
								const supported = parsed.success === true || !/unknown command/i.test(errText);
								deferred.resolve(supported);
								return;
							}
						} catch {
							// ignore non-JSON line
						}
					}
				}
				deferred.resolve(false);
			} catch {
				deferred.resolve(false);
			} finally {
				reader.releaseLock();
			}
		})();

		return await deferred.promise;
	} catch {
		return false;
	} finally {
		if (timer) clearTimeout(timer);
		try {
			proc?.kill("SIGKILL");
		} catch {
			// ignore
		}
		if (tempAgentDir) {
			await fs.rm(tempAgentDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

async function defaultDownloadBinary(url: string, destPath: string): Promise<boolean> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
	try {
		const res = await fetch(url, { redirect: "follow", signal: controller.signal });
		if (!res.ok) return false;
		const bytes = new Uint8Array(await res.arrayBuffer());
		if (bytes.byteLength < 1024 * 1024) return false;
		await fs.writeFile(destPath, bytes, { mode: 0o755 });
		await fs.chmod(destPath, 0o755);
		return true;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

async function runCmd(args: string[], timeoutMs: number): Promise<{ stdout: string; exitCode: number }> {
	const child = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			child.kill("SIGKILL");
		} catch {
			// ignore
		}
	}, timeoutMs);
	try {
		const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
		return { stdout: stdout.trim(), exitCode: timedOut ? 124 : exitCode };
	} finally {
		clearTimeout(timer);
	}
}

async function defaultExtractFromDocker(image: string, destPath: string): Promise<boolean> {
	const dockerBin = Bun.which("docker");
	if (!dockerBin) return false;
	let containerId = "";
	try {
		// Ensure image exists locally (pull if missing; ignore pull error if already cached).
		const inspect = await runCmd([dockerBin, "image", "inspect", image], 10_000);
		if (inspect.exitCode !== 0) {
			const pulled = await runCmd([dockerBin, "pull", image], DOCKER_TIMEOUT_MS);
			if (pulled.exitCode !== 0) return false;
		}
		const created = await runCmd([dockerBin, "create", image], 15_000);
		if (created.exitCode !== 0 || !created.stdout) return false;
		containerId = created.stdout.split(/\s+/)[0] ?? "";
		if (!containerId) return false;
		const copied = await runCmd([dockerBin, "cp", `${containerId}:/usr/local/bin/omp`, destPath], 30_000);
		if (copied.exitCode !== 0) return false;
		await fs.chmod(destPath, 0o755);
		return await isExecutableFile(destPath);
	} catch {
		return false;
	} finally {
		if (containerId) {
			await runCmd([dockerBin, "rm", "-f", containerId], 10_000).catch(() => undefined);
		}
	}
}

/**
 * Ensure a Native Bot Host is running our fork's `omp` sidecar (which supports
 * `get_mcp_servers`, `get_plugins`, `get_marketplaces`, `mcp_add`, `marketplace_action`, etc.).
 * If the currently configured binary is upstream npm `@oh-my-pi/pi-coding-agent`, downloads
 * or extracts our fork sidecar into `<hostDir>/bin/omp` atomically.
 */
export async function ensureNativeForkOmpBinary(
	options: EnsureNativeForkOmpOptions,
): Promise<EnsureNativeForkOmpResult> {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const probe = options.probe ?? probeOmpSupportsConnectorRpc;
	const download = options.download ?? defaultDownloadBinary;
	const extractFromDocker = options.extractFromDocker ?? defaultExtractFromDocker;

	const managedDir = path.join(options.hostDir, "bin");
	const managedBin = path.join(managedDir, "omp");

	// 1. Check already-managed fork sidecar in <hostDir>/bin/omp.
	if (await isExecutableFile(managedBin)) {
		if (await probe(managedBin)) {
			return {
				binPath: managedBin,
				upgraded: path.resolve(managedBin) !== path.resolve(options.currentBin),
				supportsConnectorRpc: true,
				source: "managed-bin",
			};
		}
	}

	// 2. Check currently configured binary.
	if (options.currentBin && (await probe(options.currentBin))) {
		return {
			binPath: options.currentBin,
			upgraded: false,
			supportsConnectorRpc: true,
			source: "current-bin",
		};
	}

	// 3. On macOS, reuse bundled fork sidecar from installed omp.app if present.
	if (platform === "darwin") {
		const macCandidates = [
			"/Applications/omp.app/Contents/Resources/omp",
			path.join(os.homedir(), "Applications", "omp.app", "Contents", "Resources", "omp"),
		];
		for (const candidate of macCandidates) {
			if ((await isExecutableFile(candidate)) && (await probe(candidate))) {
				return {
					binPath: candidate,
					upgraded: true,
					supportsConnectorRpc: true,
					source: "macos-app",
				};
			}
		}
	}

	// 4. Provision fork sidecar into <hostDir>/bin/omp (Tier 1: GitHub Release, Tier 2: Linux Docker headless image).
	await fs.mkdir(managedDir, { recursive: true, mode: 0o700 });
	const tmpBin = path.join(managedDir, `omp.tmp.${process.pid}.${Date.now()}`);

	const assetName = sidecarAssetName(platform, arch);
	if (assetName) {
		try {
			const url = `${DEFAULT_SIDECAR_RELEASE_BASE}/${assetName}`;
			if ((await download(url, tmpBin)) && (await probe(tmpBin))) {
				await fs.rename(tmpBin, managedBin);
				return {
					binPath: managedBin,
					upgraded: true,
					supportsConnectorRpc: true,
					source: "github-release",
				};
			}
		} finally {
			await fs.rm(tmpBin, { force: true }).catch(() => undefined);
		}
	}

	if (platform === "linux") {
		try {
			if ((await extractFromDocker(DEFAULT_HEADLESS_IMAGE, tmpBin)) && (await probe(tmpBin))) {
				await fs.rename(tmpBin, managedBin);
				return {
					binPath: managedBin,
					upgraded: true,
					supportsConnectorRpc: true,
					source: "docker-image",
				};
			}
		} finally {
			await fs.rm(tmpBin, { force: true }).catch(() => undefined);
		}
	}

	return {
		binPath: options.currentBin,
		upgraded: false,
		supportsConnectorRpc: false,
		source: "fallback",
	};
}
