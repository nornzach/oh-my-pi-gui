import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ensureNativeForkOmpBinary, probeOmpSupportsConnectorRpc } from "./native-omp-provisioner";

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

		// Tier 1: GitHub release succeeds
		const res1 = await ensureNativeForkOmpBinary({
			currentBin: "/usr/local/bin/upstream-omp",
			hostDir,
			platform: "linux",
			arch: "x64",
			probe: async bin => bin.includes("omp.tmp") || bin === path.join(hostDir, "bin", "omp"),
			download: async (url, dest) => {
				downloadedUrls.push(url);
				await fs.writeFile(dest, "fake-fork-binary", { mode: 0o755 });
				return true;
			},
			extractFromDocker: async () => false,
		});
		expect(res1.upgraded).toBe(true);
		expect(res1.supportsConnectorRpc).toBe(true);
		expect(res1.source).toBe("github-release");
		expect(res1.binPath).toBe(path.join(hostDir, "bin", "omp"));
		expect(downloadedUrls[0]).toContain("omp-linux-amd64");

		// Second call reuses already-managed binary without re-downloading.
		const res2 = await ensureNativeForkOmpBinary({
			currentBin: "/usr/local/bin/upstream-omp",
			hostDir,
			platform: "linux",
			arch: "x64",
			probe: async bin => bin === path.join(hostDir, "bin", "omp"),
			download: async () => {
				throw new Error("should not download again");
			},
		});
		expect(res2.source).toBe("managed-bin");
		expect(res2.binPath).toBe(path.join(hostDir, "bin", "omp"));

		// Tier 2: When GitHub release is unavailable, Linux falls back to Docker headless image extraction.
		const hostDir2 = await makeTempDir("omp-host-prov-docker-");
		const extractedImages: string[] = [];
		const res3 = await ensureNativeForkOmpBinary({
			currentBin: "/usr/local/bin/upstream-omp",
			hostDir: hostDir2,
			platform: "linux",
			arch: "arm64",
			probe: async bin => bin.includes("omp.tmp") || bin === path.join(hostDir2, "bin", "omp"),
			download: async () => false,
			extractFromDocker: async (image, dest) => {
				extractedImages.push(image);
				await fs.writeFile(dest, "fake-docker-fork-binary", { mode: 0o755 });
				return true;
			},
		});
		expect(res3.upgraded).toBe(true);
		expect(res3.source).toBe("docker-image");
		expect(extractedImages[0]).toContain("omp-bot-headless");
	});
});
