import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildReleaseNotes } from "./extract-release-notes";
import { artifactNameForKey, computeNativeInputKey, sha256File, verifyNativeProvenance } from "./native-cache";
import { expectedReleaseAssets, type ReleaseAssetInfo, verifyReleaseDraft } from "./verify-release-draft";

const FAKE_SHA512 = `${"A".repeat(86)}==`;
const FAKE_SHA512_B = `${"B".repeat(86)}==`;

describe("buildReleaseNotes", () => {
	const sidecar = {
		repo: "nornzach/oh-my-pi",
		commit: "ae2b0a8fe526e87a827e28f673e3241446740c01",
	};

	it("extracts the matching changelog section and keeps existing core SHA reference", () => {
		const changelog = [
			"# Changelog",
			"",
			"## [Unreleased]",
			"",
			"## [1.5.0] - 2026-12-14",
			"",
			"### Added",
			"- Bundled Core (`ae2b0a8fe526e87a827e28f673e3241446740c01`).",
			"",
			"## [1.4.4] - 2026-12-12",
			"- Older item",
		].join("\n");

		const notes = buildReleaseNotes("1.5.0", changelog, sidecar);
		expect(notes).toContain("## What's New in v1.5.0");
		expect(notes).toContain("### Added");
		expect(notes).toContain("ae2b0a8fe526e87a827e28f673e3241446740c01");
		expect(notes).not.toContain("Older item");
		expect(notes).not.toContain("**Bundled OMP Core:**");
	});

	it("appends the Core pin when the changelog section omits the full commit SHA", () => {
		const changelog = "## [1.5.1] - 2026-12-16\n\n### Fixed\n- Quick UI fix.\n";
		const notes = buildReleaseNotes("1.5.1", changelog, sidecar);
		expect(notes).toContain("Quick UI fix.");
		expect(notes).toContain("**Bundled OMP Core:** [`nornzach/oh-my-pi@ae2b0a8fe526e87a827e28f673e3241446740c01`]");
	});

	it("falls back cleanly when the version heading is absent from CHANGELOG.md", () => {
		const notes = buildReleaseNotes("1.5.2", "# Changelog\n\n## [Unreleased]\n", sidecar);
		expect(notes).toContain("Release `v1.5.2`.");
		expect(notes).toContain("nornzach/oh-my-pi@ae2b0a8fe526e87a827e28f673e3241446740c01");
		expect(notes).toContain("/blob/v1.5.2/CHANGELOG.md");
	});
});

describe("verifyReleaseDraft", () => {
	function validFixture(version = "1.5.1") {
		const assets: ReleaseAssetInfo[] = expectedReleaseAssets(version).map((name, index) => ({
			name,
			size: 1000 + index * 100,
		}));
		const sizeOf = (name: string) => assets.find(a => a.name === name)!.size;
		const feeds = {
			mac: {
				version,
				path: `omp-${version}-arm64-mac.zip`,
				sha512: FAKE_SHA512,
				files: [
					{
						url: `omp-${version}-arm64-mac.zip`,
						size: sizeOf(`omp-${version}-arm64-mac.zip`),
						sha512: FAKE_SHA512,
					},
					{ url: `omp-${version}-arm64.dmg`, size: sizeOf(`omp-${version}-arm64.dmg`), sha512: FAKE_SHA512_B },
					{ url: `omp-${version}-mac.zip`, size: sizeOf(`omp-${version}-mac.zip`), sha512: FAKE_SHA512_B },
					{ url: `omp-${version}.dmg`, size: sizeOf(`omp-${version}.dmg`), sha512: FAKE_SHA512_B },
				],
			},
			win: {
				version,
				path: `omp-${version}-setup.exe`,
				sha512: FAKE_SHA512,
				files: [{ url: `omp-${version}-setup.exe`, size: sizeOf(`omp-${version}-setup.exe`), sha512: FAKE_SHA512 }],
			},
			linux: {
				version,
				path: `omp-${version}.AppImage`,
				sha512: FAKE_SHA512,
				files: [
					{ url: `omp-${version}.AppImage`, size: sizeOf(`omp-${version}.AppImage`), sha512: FAKE_SHA512 },
					{ url: `omp_${version}_amd64.deb`, size: sizeOf(`omp_${version}_amd64.deb`), sha512: FAKE_SHA512_B },
					{ url: `omp-${version}-x86_64.rpm`, size: sizeOf(`omp-${version}-x86_64.rpm`), sha512: FAKE_SHA512_B },
				],
			},
		};
		return { assets, feeds };
	}

	it("accepts a complete 17-asset release with matching updater feeds", () => {
		const { assets, feeds } = validFixture("1.5.1");
		const result = verifyReleaseDraft("1.5.1", assets, feeds);
		expect(result).toEqual({ ok: true, errors: [] });
	});

	it("rejects missing assets, size mismatches, wrong versions, and mismatched primary hashes", () => {
		const { assets, feeds } = validFixture("1.5.1");
		const trimmed = assets.filter(a => a.name !== "omp-1.5.1-portable.exe");
		feeds.win.version = "1.5.0";
		feeds.mac.files[0]!.size += 1;
		feeds.linux.sha512 = FAKE_SHA512_B;

		const result = verifyReleaseDraft("1.5.1", trimmed, feeds);
		expect(result.ok).toBe(false);
		expect(result.errors.some(e => e.includes("omp-1.5.1-portable.exe"))).toBe(true);
		expect(result.errors.some(e => e.includes('latest.yml: version "1.5.0"'))).toBe(true);
		expect(result.errors.some(e => e.includes("latest-mac.yml: size mismatch"))).toBe(true);
		expect(result.errors.some(e => e.includes("latest-linux.yml: primary sha512"))).toBe(true);
	});
});

describe("native-cache", () => {
	it("changes inputKey whenever target, toolchain, or tree listing changes", () => {
		const base = computeNativeInputKey({
			target: "darwin-arm64",
			toolchain: "rustc 1.90.0",
			treeListing: "100644 blob abc\tCargo.lock\n",
		});
		const otherTarget = computeNativeInputKey({
			target: "darwin-x64",
			toolchain: "rustc 1.90.0",
			treeListing: "100644 blob abc\tCargo.lock\n",
		});
		const otherToolchain = computeNativeInputKey({
			target: "darwin-arm64",
			toolchain: "rustc 1.91.0",
			treeListing: "100644 blob abc\tCargo.lock\n",
		});
		const otherTree = computeNativeInputKey({
			target: "darwin-arm64",
			toolchain: "rustc 1.90.0",
			treeListing: "100644 blob def\tCargo.lock\n",
		});
		expect(new Set([base, otherTarget, otherToolchain, otherTree]).size).toBe(4);
		expect(artifactNameForKey("darwin-arm64", base)).toBe(`native-cache-darwin-arm64-${base.slice(0, 16)}`);
	});

	it("verifies valid provenance and rejects tampered addons or key mismatches", async () => {
		const dir = await mkdtemp(join(tmpdir(), "omp-native-cache-test-"));
		try {
			const addonPath = join(dir, "pi_natives.linux-x64.node");
			const provPath = join(dir, "provenance.json");
			await writeFile(addonPath, Buffer.from("fake-native-binary-payload"));
			const { sha256, size } = await sha256File(addonPath);
			const inputKey = computeNativeInputKey({
				target: "linux-x64",
				toolchain: "bazel 8.0.0",
				treeListing: "100644 blob 111\tCargo.lock\n",
			});
			await writeFile(
				provPath,
				JSON.stringify({
					schemaVersion: 1,
					target: "linux-x64",
					inputKey,
					coreSha: "ae2b0a8fe526e87a827e28f673e3241446740c01",
					toolchain: "bazel 8.0.0",
					addonFilename: "pi_natives.linux-x64.node",
					addonSha256: sha256,
					addonSize: size,
				}),
			);

			const ok = await verifyNativeProvenance(addonPath, provPath, {
				target: "linux-x64",
				inputKey,
				addonFilename: "pi_natives.linux-x64.node",
			});
			expect(ok.ok).toBe(true);

			const badKey = await verifyNativeProvenance(addonPath, provPath, {
				target: "linux-x64",
				inputKey: "0".repeat(64),
				addonFilename: "pi_natives.linux-x64.node",
			});
			expect(badKey.ok).toBe(false);

			await writeFile(addonPath, Buffer.from("tampered-payload-same-len!"));
			const tampered = await verifyNativeProvenance(addonPath, provPath, {
				target: "linux-x64",
				inputKey,
				addonFilename: "pi_natives.linux-x64.node",
			});
			expect(tampered.ok).toBe(false);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
