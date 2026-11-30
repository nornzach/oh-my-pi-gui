import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";

/** Filename of the bundled omp sidecar on this platform. */
export function bundledOmpFilename(): string {
	return process.platform === "win32" ? "omp.exe" : "omp";
}

export function isUsableBundledOmp(candidate: string): boolean {
	try {
		const stat = statSync(candidate);
		if (!stat.isFile() || stat.size === 0) return false;
		accessSync(candidate, process.platform === "win32" ? constants.R_OK : constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Resolve a bundled sidecar path, accepting a Windows .exe suffix when needed. */
export function resolveOmpCandidate(...parts: string[]): string | null {
	const candidate = join(...parts);
	if (isUsableBundledOmp(candidate)) return candidate;
	if (process.platform === "win32" && !candidate.toLowerCase().endsWith(".exe")) {
		const withExe = `${candidate}.exe`;
		if (isUsableBundledOmp(withExe)) return withExe;
	}
	return null;
}
