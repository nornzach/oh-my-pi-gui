import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	DEFAULT_OMP_RUNTIME,
	isNoCoreInstall,
	parseOmpRuntimePref,
	resolveOmpRuntime,
	validateExternalOmpPath,
} from "./omp-runtime";

const tempDirs: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "omp-runtime-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseOmpRuntimePref", () => {
	it("defaults to bundled for absent or malformed prefs", () => {
		expect(parseOmpRuntimePref(undefined)).toEqual(DEFAULT_OMP_RUNTIME);
		expect(parseOmpRuntimePref(null)).toEqual(DEFAULT_OMP_RUNTIME);
		expect(parseOmpRuntimePref("bundled")).toEqual(DEFAULT_OMP_RUNTIME);
		expect(parseOmpRuntimePref({ mode: "bundled" })).toEqual(DEFAULT_OMP_RUNTIME);
		expect(parseOmpRuntimePref({ mode: "external", path: 42 })).toEqual({ mode: "external", path: "" });
	});

	it("keeps a well-formed external pref", () => {
		expect(parseOmpRuntimePref({ mode: "external", path: "/opt/omp/bin/omp" })).toEqual({
			mode: "external",
			path: "/opt/omp/bin/omp",
		});
	});
});

describe("validateExternalOmpPath", () => {
	it("rejects empty and missing paths", () => {
		expect(validateExternalOmpPath("")).toBe("empty");
		expect(validateExternalOmpPath("   ")).toBe("empty");
		expect(validateExternalOmpPath("relative/omp")).toBe("not-absolute");
		expect(validateExternalOmpPath(join(tempDir(), "nope"))).toBe("missing");
	});

	it("rejects directories", () => {
		expect(validateExternalOmpPath(tempDir())).toBe("not-file");
	});

	it("accepts an executable file and rejects a non-executable one", () => {
		const dir = tempDir();
		const executable = join(dir, "omp");
		writeFileSync(executable, "#!/bin/sh\n");
		chmodSync(executable, 0o755);
		expect(validateExternalOmpPath(executable)).toBeNull();

		const plain = join(dir, "omp-plain");
		writeFileSync(plain, "not executable");
		chmodSync(plain, 0o644);
		if (process.platform !== "win32") {
			expect(validateExternalOmpPath(plain)).toBe("not-executable");
		}
	});

	it("refuses Windows script extensions and non-.exe names", () => {
		const dir = tempDir();
		if (process.platform === "win32") {
			for (const name of ["run.cmd", "run.ps1", "run.bat"]) {
				expect(validateExternalOmpPath(join(dir, name))).toBe("windows-script");
			}
			expect(validateExternalOmpPath(join(dir, "omp.sh"))).toBe("not-exe");
		} else {
			// On non-Windows the suffix checks don't apply; a missing file reports
			// `missing`, not a script reason.
			expect(validateExternalOmpPath(join(dir, "run.cmd"))).toBe("missing");
		}
	});
});

describe("isNoCoreInstall", () => {
	it("is true only when the marker file exists", () => {
		expect(isNoCoreInstall(undefined)).toBe(false);
		const dir = tempDir();
		expect(isNoCoreInstall(dir)).toBe(false);
		writeFileSync(join(dir, "external-runtime.marker.json"), "{}");
		expect(isNoCoreInstall(dir)).toBe(true);
	});
});

describe("resolveOmpRuntime", () => {
	const bundled = "/app/resources/omp";

	it("prefers the env override when it exists (bundled argv semantics)", () => {
		const dir = tempDir();
		const envPath = join(dir, "env-omp");
		writeFileSync(envPath, "");
		const res = resolveOmpRuntime({
			pref: { mode: "external", path: join(dir, "external-omp") },
			bundledPath: bundled,
			envOverride: envPath,
			resourcesPath: undefined,
		});
		expect(res).toEqual({ kind: "bundled", path: envPath });
	});

	it("ignores an env override that names a missing file", () => {
		const res = resolveOmpRuntime({
			pref: DEFAULT_OMP_RUNTIME,
			bundledPath: bundled,
			envOverride: "/missing/omp",
			resourcesPath: undefined,
		});
		expect(res).toEqual({ kind: "bundled", path: bundled });
	});

	it("returns an actionable invalid result for a broken external path — no fallback", () => {
		const res = resolveOmpRuntime({
			pref: { mode: "external", path: "/missing/omp" },
			bundledPath: bundled,
			envOverride: undefined,
			resourcesPath: undefined,
		});
		expect(res.kind).toBe("external");
		expect(res.path).toBeNull();
		expect(res.invalid).toBe("missing");
	});

	it("resolves a valid external path", () => {
		const dir = tempDir();
		const external = join(dir, "omp");
		writeFileSync(external, "");
		chmodSync(external, 0o755);
		const res = resolveOmpRuntime({
			pref: { mode: "external", path: external },
			bundledPath: bundled,
			envOverride: undefined,
			resourcesPath: undefined,
		});
		expect(res).toEqual({ kind: "external", path: external });
	});

	it("keeps the bundled discovery as the default", () => {
		const res = resolveOmpRuntime({
			pref: undefined,
			bundledPath: bundled,
			envOverride: undefined,
			resourcesPath: undefined,
		});
		expect(res).toEqual({ kind: "bundled", path: bundled });
	});
});
