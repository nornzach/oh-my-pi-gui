/**
 * Strict native-addon input hashing and provenance verification for CI releases.
 *
 * A Core version string alone is never sufficient to reuse a prebuilt `.node`
 * binary. This script hashes the exact git tree of all native Rust/Bazel build
 * inputs alongside target, platform, profile, and toolchain identity, and
 * verifies the cached addon's SHA-256 against its recorded provenance file.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Paths inside the Core monorepo that can affect compiled pi_natives outputs. */
const NATIVE_INPUT_PATHS = [
	"crates",
	"packages/natives/package.json",
	"packages/natives/scripts",
	"packages/natives/src",
	"Cargo.toml",
	"Cargo.lock",
	"rust-toolchain.toml",
	".cargo",
	"BUILD.bazel",
	"MODULE.bazel",
	"MODULE.bazel.lock",
	"bazel",
	"scripts/bazel-natives.ts",
] as const;

export interface NativeProvenance {
	schemaVersion: 1;
	target: string;
	inputKey: string;
	coreSha: string;
	toolchain: string;
	addonFilename: string;
	addonSha256: string;
	addonSize: number;
}

export async function sha256File(filePath: string): Promise<{ sha256: string; size: number }> {
	const info = await stat(filePath);
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(filePath)) hash.update(chunk);
	return { sha256: hash.digest("hex"), size: info.size };
}

export function computeNativeInputKey(params: {
	target: string;
	toolchain: string;
	treeListing: string;
	extra?: string;
}): string {
	const hash = createHash("sha256");
	hash.update("native-cache-v1\n");
	hash.update(`target=${params.target}\n`);
	hash.update(`toolchain=${params.toolchain.trim()}\n`);
	if (params.extra) hash.update(`extra=${params.extra.trim()}\n`);
	hash.update("---tree---\n");
	hash.update(params.treeListing);
	return hash.digest("hex");
}

export function artifactNameForKey(target: string, inputKey: string): string {
	return `native-cache-${target}-${inputKey.slice(0, 16)}`;
}

export async function verifyNativeProvenance(
	addonPath: string,
	provenancePath: string,
	expected: { target: string; inputKey: string; addonFilename: string },
): Promise<{ ok: true; provenance: NativeProvenance } | { ok: false; reason: string }> {
	let raw: string;
	try {
		raw = await readFile(provenancePath, "utf8");
	} catch {
		return { ok: false, reason: "missing provenance.json" };
	}

	let provenance: NativeProvenance;
	try {
		provenance = JSON.parse(raw) as NativeProvenance;
	} catch {
		return { ok: false, reason: "invalid provenance.json" };
	}

	if (provenance.schemaVersion !== 1) {
		return { ok: false, reason: `unsupported provenance schemaVersion=${String(provenance.schemaVersion)}` };
	}
	if (provenance.target !== expected.target) {
		return { ok: false, reason: `target mismatch (${provenance.target} !== ${expected.target})` };
	}
	if (provenance.inputKey !== expected.inputKey) {
		return { ok: false, reason: "inputKey mismatch" };
	}
	if (provenance.addonFilename !== expected.addonFilename) {
		return {
			ok: false,
			reason: `addonFilename mismatch (${provenance.addonFilename} !== ${expected.addonFilename})`,
		};
	}

	let measured: { sha256: string; size: number };
	try {
		measured = await sha256File(addonPath);
	} catch {
		return { ok: false, reason: `missing addon ${addonPath}` };
	}
	if (measured.size <= 0 || measured.size !== provenance.addonSize) {
		return { ok: false, reason: `addon size mismatch (${measured.size} !== ${provenance.addonSize})` };
	}
	if (measured.sha256 !== provenance.addonSha256) {
		return { ok: false, reason: "addon sha256 mismatch" };
	}

	return { ok: true, provenance };
}

function readGitTree(coreDir: string): { coreSha: string; treeListing: string } {
	const shaResult = Bun.spawnSync(["git", "-C", coreDir, "rev-parse", "HEAD"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (shaResult.exitCode !== 0) {
		throw new Error(`git rev-parse failed: ${shaResult.stderr.toString()}`);
	}
	const coreSha = shaResult.stdout.toString().trim();

	const treeResult = Bun.spawnSync(["git", "-C", coreDir, "ls-tree", "-r", "HEAD", "--", ...NATIVE_INPUT_PATHS], {
		stdout: "pipe",
		stderr: "pipe",
	});
	if (treeResult.exitCode !== 0) {
		throw new Error(`git ls-tree failed: ${treeResult.stderr.toString()}`);
	}
	const treeListing = treeResult.stdout.toString();
	if (!treeListing.trim()) {
		throw new Error(`git ls-tree returned empty native input set in ${coreDir}`);
	}
	return { coreSha, treeListing };
}

if (import.meta.main) {
	const [command, ...args] = process.argv.slice(2);
	if (command === "key") {
		const [coreDir, target, toolchain, extra] = args;
		if (!coreDir || !target || !toolchain) {
			throw new Error("Usage: bun scripts/native-cache.ts key <coreDir> <target> <toolchain> [extra]");
		}
		const { coreSha, treeListing } = readGitTree(coreDir);
		const inputKey = computeNativeInputKey({ target, toolchain, treeListing, extra });
		const artifactName = artifactNameForKey(target, inputKey);
		console.log(JSON.stringify({ coreSha, inputKey, artifactName }));
	} else if (command === "write-provenance") {
		const [addonPath, provenancePath, target, inputKey, coreSha, toolchain, addonFilename] = args;
		if (!addonPath || !provenancePath || !target || !inputKey || !coreSha || !toolchain || !addonFilename) {
			throw new Error(
				"Usage: bun scripts/native-cache.ts write-provenance <addonPath> <provenancePath> <target> <inputKey> <coreSha> <toolchain> <addonFilename>",
			);
		}
		const { sha256, size } = await sha256File(addonPath);
		const provenance: NativeProvenance = {
			schemaVersion: 1,
			target,
			inputKey,
			coreSha,
			toolchain,
			addonFilename,
			addonSha256: sha256,
			addonSize: size,
		};
		await mkdir(dirname(provenancePath), { recursive: true });
		await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`, "utf8");
		console.log(`wrote provenance for ${addonFilename} (${size} bytes, sha256=${sha256.slice(0, 12)}…)`);
	} else if (command === "verify") {
		const [cacheDir, target, inputKey, addonFilename] = args;
		if (!cacheDir || !target || !inputKey || !addonFilename) {
			throw new Error("Usage: bun scripts/native-cache.ts verify <cacheDir> <target> <inputKey> <addonFilename>");
		}
		const result = await verifyNativeProvenance(join(cacheDir, addonFilename), join(cacheDir, "provenance.json"), {
			target,
			inputKey,
			addonFilename,
		});
		if (!result.ok) {
			console.error(`native cache rejected: ${result.reason}`);
			process.exit(1);
		}
		console.log(
			`native cache verified: ${addonFilename} (${result.provenance.addonSize} bytes, sha256=${result.provenance.addonSha256.slice(0, 12)}…, built from ${result.provenance.coreSha.slice(0, 10)})`,
		);
	} else {
		throw new Error(`Unknown command "${command ?? ""}". Expected: key | write-provenance | verify`);
	}
}
