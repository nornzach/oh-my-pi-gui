import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	buildCurlDownloadArgs,
	buildCurlDownloadEnv,
	ensureNativeForkOmpBinary,
	probeOmpSupportsConnectorRpc,
} from "./native-omp-provisioner";

const cleanups: Array<() => Promise<void>> = [];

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

describe("native-omp-provisioner", () => {
	test("probeOmpSupportsConnectorRpc rejects upstream Unknown command and accepts fork response", async () => {
		const dir = await makeTempDir("omp-probe-test-");
		const fakeUpstream = path.join(dir, "upstream-omp");
		await fs.writeFile(
			fakeUpstream,
			[
				"#!/usr/bin/env sh",
				"read line",
				'echo \'{"id":"probe","type":"response","command":"get_mcp_servers","success":false,"error":"Unknown command: get_mcp_servers"}\'',
			].join("\n"),
			{ mode: 0o755 },
		);
		expect(await probeOmpSupportsConnectorRpc(fakeUpstream)).toBe(false);

		const fakeFork = path.join(dir, "fork-omp");
		await fs.writeFile(
			fakeFork,
			[
				"#!/usr/bin/env sh",
				"read line",
				'echo \'{"id":"probe","type":"response","command":"get_mcp_servers","success":true,"data":{"servers":[]}}\'',
			].join("\n"),
			{ mode: 0o755 },
		);
		expect(await probeOmpSupportsConnectorRpc(fakeFork)).toBe(true);
	});

	test("upgrades upstream Linux omp to fork sidecar via GitHub release, then falls back to Docker image extraction", async () => {
		const hostDir = await makeTempDir("omp-host-prov-");
		const downloadedUrls: string[] = [];

		// Tier 1: GitHub release succeeds with matching SHA-256 verification
		const payloadV1 = "fake-fork-binary-v1";
		const shaV1 = createHash("sha256").update(payloadV1).digest("hex");
		const res1 = await ensureNativeForkOmpBinary({
			currentBin: "/usr/local/bin/upstream-omp",
			hostDir,
			platform: "linux",
			arch: "x64",
			probe: async bin => bin.includes("omp.tmp") || bin === path.join(hostDir, "bin", "omp"),
			fetchExpectedSha256: async () => shaV1,
			download: async (url, dest) => {
				downloadedUrls.push(url);
				await fs.writeFile(dest, payloadV1, { mode: 0o755 });
				return true;
			},
			extractFromDocker: async () => false,
		});
		expect(res1.upgraded).toBe(true);
		expect(res1.supportsConnectorRpc).toBe(true);
		expect(res1.source).toBe("github-release");
		expect(res1.binPath).toBe(path.join(hostDir, "bin", "omp"));
		expect(downloadedUrls[0]).toContain("omp-linux-amd64");
		expect((await fs.readFile(path.join(hostDir, "bin", "omp.sha256"), "utf8")).trim()).toBe(shaV1);

		// Second call reuses already-managed binary without re-downloading.
		const res2 = await ensureNativeForkOmpBinary({
			currentBin: "/usr/local/bin/upstream-omp",
			hostDir,
			platform: "linux",
			arch: "x64",
			probe: async bin => bin === path.join(hostDir, "bin", "omp"),
			fetchExpectedSha256: async () => shaV1,
			download: async () => {
				throw new Error("should not download again");
			},
		});
		expect(res2.source).toBe("managed-bin");
		expect(res2.binPath).toBe(path.join(hostDir, "bin", "omp"));

		// forceCheckUpdate downloads a newer binary when remote digest changes.
		const payloadV2 = "fake-fork-binary-v2";
		const shaV2 = createHash("sha256").update(payloadV2).digest("hex");
		const resUpdated = await ensureNativeForkOmpBinary({
			currentBin: path.join(hostDir, "bin", "omp"),
			hostDir,
			platform: "linux",
			arch: "x64",
			forceCheckUpdate: true,
			probe: async bin => bin.includes("omp.tmp") || bin === path.join(hostDir, "bin", "omp"),
			fetchExpectedSha256: async () => shaV2,
			download: async (_url, dest) => {
				await fs.writeFile(dest, payloadV2, { mode: 0o755 });
				return true;
			},
		});
		expect(resUpdated.upgraded).toBe(true);
		expect(resUpdated.source).toBe("github-release");
		expect(await fs.readFile(path.join(hostDir, "bin", "omp"), "utf8")).toBe(payloadV2);
		expect((await fs.readFile(path.join(hostDir, "bin", "omp.sha256"), "utf8")).trim()).toBe(shaV2);

		// explicitBin honors user-specified OMP_BOT_BIN before managed bin if it passes probe.
		const resExplicit = await ensureNativeForkOmpBinary({
			currentBin: "/custom/my-fork-omp",
			hostDir,
			platform: "linux",
			arch: "x64",
			explicitBin: true,
			probe: async bin => bin === "/custom/my-fork-omp",
			fetchExpectedSha256: async () => null,
		});
		expect(resExplicit.source).toBe("current-bin");
		expect(resExplicit.binPath).toBe("/custom/my-fork-omp");

		// Tier 2: SHA-256 mismatch rejects GitHub download and falls back to Docker (retrying with forcePull=true if cached image fails probe).
		const hostDir2 = await makeTempDir("omp-host-prov-docker-");
		const dockerPullFlags: boolean[] = [];
		const res3 = await ensureNativeForkOmpBinary({
			currentBin: "/usr/local/bin/upstream-omp",
			hostDir: hostDir2,
			platform: "linux",
			arch: "arm64",
			probe: async bin => {
				if (bin === path.join(hostDir2, "bin", "omp")) return true;
				const content = await fs.readFile(bin, "utf8").catch(() => "");
				return content === "fresh-pulled-fork-binary";
			},
			fetchExpectedSha256: async () => "0".repeat(64),
			download: async (_url, dest) => {
				await fs.writeFile(dest, "tampered-binary", { mode: 0o755 });
				return true;
			},
			extractFromDocker: async (_image, dest, forcePull = false) => {
				dockerPullFlags.push(forcePull);
				await fs.writeFile(dest, forcePull ? "fresh-pulled-fork-binary" : "stale-cached-upstream", { mode: 0o755 });
				return true;
			},
		});
		expect(res3.upgraded).toBe(true);
		expect(res3.source).toBe("docker-image");
		expect(dockerPullFlags).toEqual([false, true]);
	});

	test("resolves macOS darwin-arm64 and darwin-amd64 sidecar assets and reports fallback diagnostics", async () => {
		const hostDir = await makeTempDir("omp-host-prov-darwin-");
		const requestedUrls: string[] = [];
		const payload = "fake-darwin-arm64-sidecar";
		const sha = createHash("sha256").update(payload).digest("hex");

		const resOk = await ensureNativeForkOmpBinary({
			currentBin: "",
			hostDir,
			platform: "darwin",
			arch: "arm64",
			probe: async bin => bin.includes("omp.tmp") || bin === path.join(hostDir, "bin", "omp"),
			fetchExpectedSha256: async () => sha,
			download: async (url, dest) => {
				requestedUrls.push(url);
				await fs.writeFile(dest, payload, { mode: 0o755 });
				return true;
			},
		});
		expect(resOk.supportsConnectorRpc).toBe(true);
		expect(resOk.source).toBe("github-release");
		expect(requestedUrls[0]).toContain("omp-darwin-arm64");

		const hostDirFail = await makeTempDir("omp-host-prov-darwin-fail-");
		const resFail = await ensureNativeForkOmpBinary({
			currentBin: "",
			hostDir: hostDirFail,
			platform: "darwin",
			arch: "x64",
			probe: async () => false,
			fetchExpectedSha256: async () => null,
			download: async url => {
				requestedUrls.push(url);
				return false;
			},
		});
		expect(resFail.supportsConnectorRpc).toBe(false);
		expect(resFail.source).toBe("fallback");
		expect(requestedUrls[1]).toContain("omp-darwin-amd64");
		expect(resFail.diagnostic).toContain("omp-darwin-amd64");
	});

	test("P1-25: fails closed and never executes tmpBin when expectedSha fails to fetch", async () => {
		const hostDir = await makeTempDir("omp-host-prov-failclosed-");
		let probedTmp = false;
		const res = await ensureNativeForkOmpBinary({
			currentBin: "",
			hostDir,
			platform: "linux",
			arch: "x64",
			extractFromDocker: async () => false,
			fetchExpectedSha256: async () => null,
			download: async (_url, dest) => {
				await fs.writeFile(dest, "unverified-binary-payload", { mode: 0o755 });
				return true;
			},
			probe: async bin => {
				if (bin.includes("omp.tmp")) probedTmp = true;
				return true;
			},
		});
		expect(probedTmp).toBe(false);
		expect(res.source).not.toBe("github-release");
		expect(res.diagnostic).toContain("SHA-256 digest unavailable");
		await expect(fs.stat(path.join(hostDir, "bin", "omp"))).rejects.toThrow();
	});

	test("#159 Finding #1: curl fallback keeps proxy credentials out of argv and passes sanitized proxy env", () => {
		const url = "https://github.com/org/repo/releases/download/v1/omp";
		const proxyWithSecret = "http://alice:s3cr3t-curl-pass@127.0.0.1:7890";
		const args = buildCurlDownloadArgs("curl", url, "/tmp/omp");
		expect(args).not.toContain("-x");
		expect(args.join(" ")).not.toContain("s3cr3t-curl-pass");
		expect(args).toContain(url);

		const withPiProxy = buildCurlDownloadEnv(url, {
			PI_PROXY: proxyWithSecret,
			HTTPS_PROXY: "http://127.0.0.1:7891",
			ALL_PROXY: "socks5://127.0.0.1:1080",
			PATH: "/usr/bin",
		});
		expect(withPiProxy.HTTPS_PROXY).toBe(proxyWithSecret);
		expect(withPiProxy.HTTP_PROXY).toBe(proxyWithSecret);
		expect(withPiProxy.https_proxy).toBe(proxyWithSecret);
		expect(withPiProxy.http_proxy).toBe(proxyWithSecret);
		expect(withPiProxy.ALL_PROXY).toBe("");
		expect(withPiProxy.all_proxy).toBe("");
		expect(withPiProxy.PI_PROXY).toBe("");
		expect(withPiProxy.PATH).toBe("/usr/bin");

		const bypassed = buildCurlDownloadEnv(url, {
			PI_PROXY: proxyWithSecret,
			NO_PROXY: "github.com",
		});
		expect(bypassed.HTTPS_PROXY).toBe("");
		expect(bypassed.HTTP_PROXY).toBe("");
		expect(bypassed.ALL_PROXY).toBe("");
		expect(bypassed.PI_PROXY).toBe("");

		const socksOnly = buildCurlDownloadEnv(url, {
			ALL_PROXY: "socks5://127.0.0.1:1080",
		});
		expect(socksOnly.ALL_PROXY).toBe("");
		expect(socksOnly.HTTPS_PROXY).toBe("");
		expect(socksOnly.HTTP_PROXY).toBe("");
	});
});
