import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Subprocess } from "bun";
import { resolveHttpProxyForUrl } from "../../shared/proxy";

const DEFAULT_SIDECAR_RELEASE_BASE =
	process.env.OMP_BOT_SIDECAR_RELEASE_URL?.trim().replace(/\/+$/, "") ||
	"https://github.com/nornzach/oh-my-pi-gui/releases/download/sidecar-latest";
const DEFAULT_HEADLESS_IMAGE = process.env.OMP_BOT_HEADLESS_IMAGE?.trim() || "ghcr.io/nornzach/omp-bot-headless:latest";
const PROBE_TIMEOUT_MS = 25_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const DOCKER_TIMEOUT_MS = 180_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export interface EnsureNativeForkOmpOptions {
	currentBin: string;
	hostDir: string;
	platform?: NodeJS.Platform;
	arch?: string;
	explicitBin?: boolean;
	forceCheckUpdate?: boolean;
	probe?: (binPath: string) => Promise<boolean>;
	download?: (url: string, destPath: string) => Promise<boolean>;
	fetchExpectedSha256?: (shaUrl: string) => Promise<string | null>;
	extractFromDocker?: (image: string, destPath: string, forcePull?: boolean) => Promise<boolean>;
}

export interface EnsureNativeForkOmpResult {
	binPath: string;
	upgraded: boolean;
	supportsConnectorRpc: boolean;
	source: "managed-bin" | "current-bin" | "macos-app" | "github-release" | "docker-image" | "fallback";
	diagnostic?: string;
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
		if (!st.isFile() || st.size === 0) return false;
		await fs.access(filePath, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function sha256OfFile(filePath: string): Promise<string> {
	const bytes = await fs.readFile(filePath);
	return createHash("sha256").update(bytes).digest("hex");
}

function isTransientHttpStatus(status: number): boolean {
	return status === 408 || status === 429 || status >= 500;
}

async function defaultFetchExpectedSha256(shaUrl: string): Promise<string | null> {
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 25_000);
		try {
			const res = await fetch(shaUrl, { redirect: "follow", signal: controller.signal });
			if (res.ok) {
				const text = (await res.text()).trim();
				const token = text.split(/\s+/)[0] ?? "";
				return SHA256_HEX_RE.test(token) ? token.toLowerCase() : null;
			}
			if (!isTransientHttpStatus(res.status)) return null;
		} catch {
			// retry transient network failure
		} finally {
			clearTimeout(timer);
		}
		if (attempt === 0) await Bun.sleep(1_000);
	}
	return null;
}

/**
 * Verify that `ompBin` supports our fork's GUI connector RPC commands (`get_mcp_servers`),
 * rejecting upstream npm `@oh-my-pi/pi-coding-agent` builds that return `Unknown command`.
 * Isolates `HOME` + `PI_CODING_AGENT_DIR` so host plugins/MCPs never slow down or time out the probe.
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
				HOME: tempAgentDir,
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

interface DownloadAttemptOutcome {
	ok: boolean;
	reason?: string;
}

const CURL_PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"PI_PROXY",
	"http_proxy",
	"https_proxy",
	"all_proxy",
] as const;

/**
 * Builds `curl` argv WITHOUT `-x <proxy>` so Basic Auth proxy credentials never
 * appear in `ps aux` or `/proc/<pid>/cmdline` (P4-01, #159 Finding #1).
 */
export function buildCurlDownloadArgs(curlBin: string, url: string, destPath: string): string[] {
	return [
		curlBin,
		"-fsSL",
		"--retry",
		"2",
		"--retry-delay",
		"1",
		"--connect-timeout",
		"15",
		"--max-time",
		"120",
		"-o",
		destPath,
		url,
	];
}

/**
 * Builds a sanitized child environment for the `curl` fallback matching
 * `resolveHttpProxyForUrl(url, baseEnv)`: forwards `PI_PROXY`/HTTP/HTTPS proxy
 * via env vars (never argv) and clears all proxy vars to `""` when bypassed by
 * `NO_PROXY`, local/IMDS, or unsupported `socks*://` schemes.
 */
export function buildCurlDownloadEnv(
	url: string,
	baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(baseEnv)) {
		if (typeof v === "string") out[k] = v;
	}
	const resolvedProxy = resolveHttpProxyForUrl(url, baseEnv);
	if (resolvedProxy) {
		out.HTTP_PROXY = resolvedProxy;
		out.HTTPS_PROXY = resolvedProxy;
		out.http_proxy = resolvedProxy;
		out.https_proxy = resolvedProxy;
		out.ALL_PROXY = "";
		out.all_proxy = "";
		out.PI_PROXY = "";
	} else {
		for (const key of CURL_PROXY_ENV_KEYS) {
			out[key] = "";
		}
	}
	return out;
}

async function defaultDownloadBinaryWithDetail(url: string, destPath: string): Promise<DownloadAttemptOutcome> {
	let lastReason = "download failed";
	let hardClientError = false;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
		try {
			const res = await fetch(url, { redirect: "follow", signal: controller.signal });
			if (!res.ok) {
				lastReason = `HTTP ${res.status}`;
				if (!isTransientHttpStatus(res.status)) {
					hardClientError = true;
					return { ok: false, reason: lastReason };
				}
			} else {
				const bytes = new Uint8Array(await res.arrayBuffer());
				if (bytes.byteLength < 1024 * 1024) {
					return { ok: false, reason: `unexpected small payload (${bytes.byteLength} bytes)` };
				}
				await fs.writeFile(destPath, bytes, { mode: 0o755 });
				await fs.chmod(destPath, 0o755);
				return { ok: true };
			}
		} catch (err) {
			lastReason = err instanceof Error ? err.message : String(err);
		} finally {
			clearTimeout(timer);
		}
		if (attempt === 0) await Bun.sleep(1_500);
	}

	// Fall back to curl on transient fetch/TLS/proxy failures (never on HTTP 404/403).
	if (!hardClientError) {
		const curlBin = Bun.which("curl");
		if (curlBin) {
			const res = await runCmd(
				buildCurlDownloadArgs(curlBin, url, destPath),
				DOWNLOAD_TIMEOUT_MS + 10_000,
				buildCurlDownloadEnv(url, process.env),
			);
			if (res.exitCode === 0) {
				try {
					const st = await fs.stat(destPath);
					if (st.isFile() && st.size >= 1024 * 1024) {
						await fs.chmod(destPath, 0o755);
						return { ok: true };
					}
					lastReason = `curl downloaded unexpected small payload (${st.size} bytes)`;
				} catch {
					// fall through
				}
			}
		}
	}

	return { ok: false, reason: lastReason };
}

async function runCmd(
	args: string[],
	timeoutMs: number,
	env?: Record<string, string>,
): Promise<{ stdout: string; exitCode: number }> {
	const child = Bun.spawn(args, {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "ignore",
		...(env ? { env } : {}),
	});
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

async function defaultExtractFromDocker(image: string, destPath: string, forcePull = false): Promise<boolean> {
	const dockerBin = Bun.which("docker");
	if (!dockerBin) return false;
	let containerId = "";
	try {
		const inspect = forcePull ? { exitCode: 1 } : await runCmd([dockerBin, "image", "inspect", image], 10_000);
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
 * or extracts our fork sidecar into `<hostDir>/bin/omp` atomically. When `forceCheckUpdate`
 * is set (during `upgrade.sh`), refreshes `<hostDir>/bin/omp` if a newer digest is published.
 */
export async function ensureNativeForkOmpBinary(
	options: EnsureNativeForkOmpOptions,
): Promise<EnsureNativeForkOmpResult> {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const probe = options.probe ?? probeOmpSupportsConnectorRpc;
	const customDownload = options.download;
	const fetchExpectedSha256 = options.fetchExpectedSha256 ?? defaultFetchExpectedSha256;
	const extractFromDocker = options.extractFromDocker ?? defaultExtractFromDocker;
	const diagnostics: string[] = [];

	const managedDir = path.join(options.hostDir, "bin");
	const managedBin = path.join(managedDir, "omp");
	const managedShaFile = path.join(managedDir, "omp.sha256");
	const assetName = sidecarAssetName(platform, arch);

	// 1. Honor an explicitly configured OMP_BOT_BIN override if it already passes the connector RPC probe.
	if (options.explicitBin && options.currentBin && !options.forceCheckUpdate) {
		if (await probe(options.currentBin)) {
			return {
				binPath: options.currentBin,
				upgraded: false,
				supportsConnectorRpc: true,
				source: "current-bin",
			};
		}
	}

	// 2. Check already-managed fork sidecar in <hostDir>/bin/omp (with optional SHA-256 update check during upgrades).
	const hasManaged = await isExecutableFile(managedBin);
	if (hasManaged && (await probe(managedBin))) {
		if (options.forceCheckUpdate && assetName) {
			const remoteSha = await fetchExpectedSha256(`${DEFAULT_SIDECAR_RELEASE_BASE}/${assetName}.sha256`);
			const localSha = (await fs.readFile(managedShaFile, "utf8").catch(() => "")).trim().toLowerCase();
			const actualLocalSha = localSha || (await sha256OfFile(managedBin).catch(() => ""));
			if (!remoteSha || remoteSha === actualLocalSha) {
				return {
					binPath: managedBin,
					upgraded: path.resolve(managedBin) !== path.resolve(options.currentBin),
					supportsConnectorRpc: true,
					source: "managed-bin",
				};
			}
			// Fall through to download the newer published digest (keeping existing managedBin intact if download fails).
		} else {
			return {
				binPath: managedBin,
				upgraded: path.resolve(managedBin) !== path.resolve(options.currentBin),
				supportsConnectorRpc: true,
				source: "managed-bin",
			};
		}
	}

	// 3. Check currently configured binary when not forcing a sidecar update.
	if (
		!options.forceCheckUpdate &&
		options.currentBin &&
		path.resolve(options.currentBin) !== path.resolve(managedBin)
	) {
		if (await probe(options.currentBin)) {
			return {
				binPath: options.currentBin,
				upgraded: false,
				supportsConnectorRpc: true,
				source: "current-bin",
			};
		}
	}

	const findMacAppSidecar = async (): Promise<string | null> => {
		if (platform !== "darwin") return null;
		const macCandidates = [
			"/Applications/omp.app/Contents/Resources/omp",
			path.join(os.homedir(), "Applications", "omp.app", "Contents", "Resources", "omp"),
		];
		for (const candidate of macCandidates) {
			if ((await isExecutableFile(candidate)) && (await probe(candidate))) {
				return candidate;
			}
		}
		return null;
	};

	// 4. On macOS, reuse bundled fork sidecar from installed omp.app if present (never preempt forceCheckUpdate).
	if (!options.forceCheckUpdate && platform === "darwin") {
		const macSidecar = await findMacAppSidecar();
		if (macSidecar) {
			return {
				binPath: macSidecar,
				upgraded: path.resolve(macSidecar) !== path.resolve(options.currentBin),
				supportsConnectorRpc: true,
				source: "macos-app",
			};
		}
	}

	// 5. Provision fork sidecar into <hostDir>/bin/omp (Tier 1: GitHub Release + SHA-256 check, Tier 2: Linux Docker headless image).
	await fs.mkdir(managedDir, { recursive: true, mode: 0o700 });
	const tmpBin = path.join(managedDir, `omp.tmp.${process.pid}.${Date.now()}`);

	if (assetName) {
		try {
			const url = `${DEFAULT_SIDECAR_RELEASE_BASE}/${assetName}`;
			const expectedSha = await fetchExpectedSha256(`${url}.sha256`);
			const outcome: DownloadAttemptOutcome = customDownload
				? { ok: await customDownload(url, tmpBin) }
				: await defaultDownloadBinaryWithDetail(url, tmpBin);
			if (outcome.ok) {
				const actualSha = await sha256OfFile(tmpBin).catch(() => "");
				const digestOk = Boolean(expectedSha) && actualSha !== "" && actualSha === expectedSha;
				if (!digestOk) {
					diagnostics.push(
						expectedSha
							? `${assetName} SHA-256 verification failed`
							: `${assetName} SHA-256 digest unavailable; refusing unverified binary`,
					);
				} else if (await probe(tmpBin)) {
					await fs.rename(tmpBin, managedBin);
					if (actualSha) {
						await fs.writeFile(managedShaFile, `${actualSha}\n`, { mode: 0o600 }).catch(() => undefined);
					}
					return {
						binPath: managedBin,
						upgraded: true,
						supportsConnectorRpc: true,
						source: "github-release",
					};
				} else {
					diagnostics.push(`${assetName} failed connector RPC probe`);
				}
			} else {
				diagnostics.push(`GitHub Release ${assetName} unavailable (${outcome.reason ?? "download failed"})`);
			}
		} finally {
			await fs.rm(tmpBin, { force: true }).catch(() => undefined);
		}
	} else {
		diagnostics.push(`no prebuilt sidecar asset mapping for ${platform}/${arch}`);
	}

	if (platform === "linux") {
		const pullModes = options.forceCheckUpdate ? [true] : [false, true];
		for (const forcePull of pullModes) {
			try {
				if ((await extractFromDocker(DEFAULT_HEADLESS_IMAGE, tmpBin, forcePull)) && (await probe(tmpBin))) {
					const actualSha = await sha256OfFile(tmpBin).catch(() => "");
					await fs.rename(tmpBin, managedBin);
					if (actualSha) {
						await fs.writeFile(managedShaFile, `${actualSha}\n`, { mode: 0o600 }).catch(() => undefined);
					}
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
	}

	// If forceCheckUpdate failed offline, retain the still-valid managedBin rather than downgrading to fallback.
	if (hasManaged && (await probe(managedBin))) {
		return {
			binPath: managedBin,
			upgraded: path.resolve(managedBin) !== path.resolve(options.currentBin),
			supportsConnectorRpc: true,
			source: "managed-bin",
		};
	}

	// Offline last-resort fallback during forceCheckUpdate on macOS: reuse bundled omp.app sidecar if available.
	if (options.forceCheckUpdate && platform === "darwin") {
		const macSidecar = await findMacAppSidecar();
		if (macSidecar) {
			return {
				binPath: macSidecar,
				upgraded: path.resolve(macSidecar) !== path.resolve(options.currentBin),
				supportsConnectorRpc: true,
				source: "macos-app",
				...(diagnostics.length > 0 ? { diagnostic: diagnostics.join("; ") } : {}),
			};
		}
	}

	return {
		binPath: options.currentBin,
		upgraded: false,
		supportsConnectorRpc: false,
		source: "fallback",
		...(diagnostics.length > 0 ? { diagnostic: diagnostics.join("; ") } : {}),
	};
}
