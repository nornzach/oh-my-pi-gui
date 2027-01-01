import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import {
	buildSafeTarGz,
	buildSafeTarGzAsync,
	extractSafeTarEntries,
	extractSafeTarGzBase64,
	isAllowedAgentSeedPath,
	normalizeSafeTarPath,
	parseSafeTarGz,
	parseSafeTarGzBase64,
} from "./safe-tar";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	while (cleanups.length > 0) {
		await cleanups.pop()?.();
	}
});

function buildRawTarHeader(opts: {
	name: string;
	typeflag?: string;
	size?: number;
	linkname?: string;
	mode?: number;
}): Uint8Array {
	const header = new Uint8Array(512);
	const enc = new TextEncoder();
	header.set(enc.encode(opts.name).subarray(0, 100), 0);
	header.set(enc.encode(`${(opts.mode ?? 0o644).toString(8).padStart(7, "0")}\0`), 100);
	header.set(enc.encode("0000000\0"), 108);
	header.set(enc.encode("0000000\0"), 116);
	header.set(enc.encode(`${(opts.size ?? 0).toString(8).padStart(11, "0")}\0`), 124);
	header.set(
		enc.encode(
			`${Math.floor(Date.now() / 1000)
				.toString(8)
				.padStart(11, "0")}\0`,
		),
		136,
	);
	header.fill(0x20, 148, 156);
	header[156] = (opts.typeflag ?? "0").charCodeAt(0);
	if (opts.linkname) {
		header.set(enc.encode(opts.linkname).subarray(0, 100), 157);
	}
	header.set(enc.encode("ustar\0"), 257);
	header.set(enc.encode("00"), 263);
	let sum = 0;
	for (let i = 0; i < 512; i += 1) sum += header[i]!;
	header.set(enc.encode(`${sum.toString(8).padStart(6, "0")}\0 `), 148);
	return header;
}

function packRawTarGz(blocks: Uint8Array[]): Uint8Array {
	const total = blocks.reduce((acc, b) => acc + b.byteLength, 0) + 1024;
	const tar = new Uint8Array(total);
	let offset = 0;
	for (const block of blocks) {
		tar.set(block, offset);
		offset += block.byteLength;
	}
	return new Uint8Array(gzipSync(tar));
}

describe("safe-tar Tier-1 security & persistence suite", () => {
	test("normalizeSafeTarPath and isAllowedAgentSeedPath reject traversal, absolute, drive, and control paths", () => {
		expect(normalizeSafeTarPath("skills/demo/SKILL.md")).toBe("skills/demo/SKILL.md");
		expect(normalizeSafeTarPath("./models.yml")).toBe("models.yml");
		expect(normalizeSafeTarPath("sub\\file.txt")).toBe("sub/file.txt");

		expect(normalizeSafeTarPath("")).toBeNull();
		expect(normalizeSafeTarPath(".")).toBeNull();
		expect(normalizeSafeTarPath("../etc/passwd")).toBeNull();
		expect(normalizeSafeTarPath("a/../../b")).toBeNull();
		expect(normalizeSafeTarPath("/etc/passwd")).toBeNull();
		expect(normalizeSafeTarPath("C:\\Windows\\System32")).toBeNull();
		expect(normalizeSafeTarPath("good\0evil.txt")).toBeNull();
		expect(normalizeSafeTarPath("good\nevil.txt")).toBeNull();

		expect(isAllowedAgentSeedPath("models.yml")).toBe(true);
		expect(isAllowedAgentSeedPath("agent.db")).toBe(true);
		expect(isAllowedAgentSeedPath("skills/my-skill/SKILL.md")).toBe(true);
		expect(isAllowedAgentSeedPath("omp-plugins/installed_plugins.json")).toBe(true);
		expect(isAllowedAgentSeedPath("omp-plugins/cache/plugins/demo/index.js")).toBe(true);
		expect(isAllowedAgentSeedPath("extensions/arbitrary.ts")).toBe(false);
		expect(isAllowedAgentSeedPath(".ssh/id_rsa")).toBe(false);
	});

	test("roundtrips buildSafeTarGz / buildSafeTarGzAsync including >100B multi-byte UTF-8 PAX filenames and executables", async () => {
		const longUtf8Name = `docs/深度测试_${"安全性与归档完整性验证方案".repeat(4)}.md`;
		expect(Buffer.byteLength(longUtf8Name, "utf8")).toBeGreaterThan(100);
		const entries = [
			{
				path: "run.sh",
				kind: "file" as const,
				mode: 0o755,
				content: new TextEncoder().encode("#!/bin/sh\necho hi\n"),
			},
			{ path: longUtf8Name, kind: "file" as const, mode: 0o644, content: new TextEncoder().encode("你好世界") },
			{ path: "empty-dir", kind: "dir" as const, mode: 0o755, content: new Uint8Array() },
		];

		const gzSync = buildSafeTarGz(entries);
		const parsedSync = await parseSafeTarGz(gzSync);
		expect(parsedSync.map(e => e.path)).toEqual(["run.sh", longUtf8Name, "empty-dir"]);
		expect(new TextDecoder().decode(parsedSync[1]!.content)).toBe("你好世界");
		expect(parsedSync[0]!.mode & 0o777).toBe(0o755);

		const gzAsync = await buildSafeTarGzAsync(entries);
		const parsedB64 = await parseSafeTarGzBase64(Buffer.from(gzAsync).toString("base64"));
		expect(parsedB64).toHaveLength(3);
	});

	test("rejects symlinks, hardlinks, device nodes, FIFOs, and path traversal entries inside tarballs", async () => {
		// Symlink typeflag '2'
		const symlinkGz = packRawTarGz([
			buildRawTarHeader({ name: "evil-link", typeflag: "2", linkname: "/etc/passwd" }),
		]);
		await expect(parseSafeTarGz(symlinkGz)).rejects.toThrow(/symlink|links|device|unsupported/i);

		// Hardlink typeflag '1'
		const hardlinkGz = packRawTarGz([
			buildRawTarHeader({ name: "hard-link", typeflag: "1", linkname: "/etc/shadow" }),
		]);
		await expect(parseSafeTarGz(hardlinkGz)).rejects.toThrow(/hardlink|link|device|unsupported/i);

		// Character device '3' and FIFO '6'
		const charDevGz = packRawTarGz([buildRawTarHeader({ name: "devnull", typeflag: "3" })]);
		await expect(parseSafeTarGz(charDevGz)).rejects.toThrow(/device|unsupported/i);
		const fifoGz = packRawTarGz([buildRawTarHeader({ name: "pipe", typeflag: "6" })]);
		await expect(parseSafeTarGz(fifoGz)).rejects.toThrow(/device|unsupported/i);

		// Traversal path '../escape.txt'
		const traversalGz = packRawTarGz([buildRawTarHeader({ name: "../escape.txt", typeflag: "0", size: 0 })]);
		await expect(parseSafeTarGz(traversalGz)).rejects.toThrow(/unsafe|invalid|escape/i);

		// Global PAX header 'g' rejected
		const globalPaxGz = packRawTarGz([buildRawTarHeader({ name: "pax_global_header", typeflag: "g", size: 0 })]);
		await expect(parseSafeTarGz(globalPaxGz)).rejects.toThrow(/pax global|global pax|unsupported/i);
	});

	test("enforces compressed byte cap, uncompressed byte cap, entry count cap, and allowPath filter", async () => {
		const manyEntries = Array.from({ length: 10 }, (_, i) => ({
			path: `f-${i}.txt`,
			kind: "file" as const,
			mode: 0o644,
			content: new TextEncoder().encode("x".repeat(200)),
		}));
		const gz = buildSafeTarGz(manyEntries);

		await expect(parseSafeTarGz(gz, { maxCompressedBytes: 10 })).rejects.toThrow(/exceed|limit|large/i);
		await expect(parseSafeTarGz(gz, { maxEntries: 5 })).rejects.toThrow(/entries|limit/i);
		await expect(parseSafeTarGz(gz, { maxUncompressedBytes: 1_000 })).rejects.toThrow(/uncompressed|limit|large/i);

		const filtered = await parseSafeTarGz(gz, { allowPath: p => p === "f-0.txt" || p === "f-1.txt" });
		expect(filtered.map(e => e.path)).toEqual(["f-0.txt", "f-1.txt"]);
	});

	test("extractSafeTarEntries & extractSafeTarGzBase64 refuse symlink directory escapes on disk and respect onlyIfMissing", async () => {
		const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-safetar-root-"));
		const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-safetar-out-"));
		cleanups.push(() => fs.rm(rootDir, { recursive: true, force: true }));
		cleanups.push(() => fs.rm(outsideDir, { recursive: true, force: true }));

		// Seed existing file + symlink pointing outside rootDir
		await fs.writeFile(path.join(rootDir, "existing.txt"), "keep-me");
		await fs.symlink(outsideDir, path.join(rootDir, "escape"));

		// 1) onlyIfMissing preserves existing.txt while writing new.txt
		const okGz = buildSafeTarGz([
			{ path: "existing.txt", kind: "file", mode: 0o644, content: new TextEncoder().encode("overwrite-attempt") },
			{ path: "sub/new.txt", kind: "file", mode: 0o644, content: new TextEncoder().encode("hello-safe") },
		]);
		const extractedCount = await extractSafeTarGzBase64(Buffer.from(okGz).toString("base64"), rootDir, {
			onlyIfMissing: true,
		});
		expect(extractedCount).toBe(1);
		expect(await fs.readFile(path.join(rootDir, "existing.txt"), "utf8")).toBe("keep-me");
		expect(await fs.readFile(path.join(rootDir, "sub/new.txt"), "utf8")).toBe("hello-safe");

		// 2) Extracting through an existing symlink directory fails closed and never writes outside rootDir
		await expect(
			extractSafeTarEntries(
				[{ path: "escape/pwned.txt", kind: "file", mode: 0o644, content: new TextEncoder().encode("bad") }],
				rootDir,
			),
		).rejects.toThrow(/symlink|escape/i);
		await expect(fs.stat(path.join(outsideDir, "pwned.txt"))).rejects.toThrow();
	});
});
