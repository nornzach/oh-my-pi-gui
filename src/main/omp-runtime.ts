import { accessSync, constants, type Stats, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseOmpRuntimePref } from "../shared/omp-runtime";
import { resolveOmpCandidate } from "./bundled-omp-path";

export type { OmpRuntimeConfig } from "../shared/omp-runtime";
export { DEFAULT_OMP_RUNTIME, parseOmpRuntimePref } from "../shared/omp-runtime";

/**
 * Where a GUI sidecar binary comes from. `resolveBundledOmp` (index.ts) owns
 * the bundled discovery walk; this module resolves the user-selectable runtime
 * source on top of it and validates external paths. The spawn layer decides
 * argv from this kind: `bundled` builds are always the oh-my-pi fork and keep
 * fork-only launch flags, `external` builds speak the official wire surface
 * and never get fork-only flags (they would fail the spawn).
 */
export type OmpRuntimeKind = "bundled" | "external";

export interface OmpRuntimeResolution {
	kind: OmpRuntimeKind;
	/** Resolved binary path; null when nothing usable was found. */
	path: string | null;
	/**
	 * External mode only: a machine-readable reason code for a rejected path,
	 * mapped to a localized message at the spawn site. Never a fallback.
	 */
	invalid?: ExternalPathError;
}

/** Why a user-provided external path was rejected (mapped to i18n at the edge). */
export type ExternalPathError =
	| "empty"
	| "not-absolute"
	| "windows-script"
	| "not-exe"
	| "missing"
	| "not-file"
	| "not-executable";

/** Windows script extensions spawn only through a shell; refuse them outright. */
const WINDOWS_SCRIPT_SUFFIXES = [".cmd", ".ps1", ".bat"] as const;

/**
 * Validate a user-provided external binary. Returns a reason code when the
 * path cannot be spawned directly (missing, directory, unexecutable, or a
 * Windows script extension). Never resolves symlinks beyond what stat follows
 * by default; the value is only used as a direct spawn target.
 */
export function validateExternalOmpPath(path: string): ExternalPathError | null {
	if (typeof path !== "string" || path.trim() === "") return "empty";
	const trimmed = path.trim();
	// The binary is spawned from per-project cwds; a relative path would point
	// at a different target (or ENOENT) depending on the active workspace, so
	// only absolute paths are accepted.
	if (!isAbsolute(trimmed)) return "not-absolute";
	if (process.platform === "win32") {
		const lower = trimmed.toLowerCase();
		if (WINDOWS_SCRIPT_SUFFIXES.some(suffix => lower.endsWith(suffix))) return "windows-script";
		if (!lower.endsWith(".exe")) return "not-exe";
	}
	let stats: Stats;
	try {
		stats = statSync(trimmed);
	} catch {
		return "missing";
	}
	if (!stats.isFile()) return "not-file";
	if (process.platform !== "win32") {
		try {
			accessSync(trimmed, constants.X_OK);
		} catch {
			return "not-executable";
		}
	}
	return null;
}

export interface ResolveOmpRuntimeArgs {
	/** Raw `prefs.ompRuntime` value (unknown shape tolerated). */
	pref: unknown;
	/** Result of the bundled discovery walk; null when no bundled binary exists. */
	bundledPath: string | null;
	/** `process.env.OMP_BUNDLED_OMP`, the pre-existing explicit dev override. */
	envOverride: string | undefined;
	/** `process.resourcesPath` for packaged path lookup context. */
	resourcesPath: string | undefined;
}

/**
 * True when the running install is a no-core package (ships without the
 * bundled sidecar). Identified by a positive marker file the no-core builder
 * places at `resourcesPath`, never by "the binary is absent" — a corrupted
 * bundled install is a different diagnosis with different instructions.
 */
export function isNoCoreInstall(resourcesPath: string | undefined): boolean {
	if (!resourcesPath) return false;
	return statSync(join(resourcesPath, "external-runtime.marker.json"), { throwIfNoEntry: false }) !== undefined;
}

/**
 * Resolve which omp binary a spawn should run.
 *
 * Precedence (each step is explicit, none probes or guesses):
 * 1. `OMP_BUNDLED_OMP` env override — pre-existing dev knob, keeps its
 *    historical `bundled` argv semantics exactly.
 * 2. The persisted external preference — validated here; an invalid path is
 *    an actionable error (`invalid`), never a silent fallback to bundled.
 * 3. The bundled discovery walk (`resolveBundledOmp`), the unchanged default.
 */
export function resolveOmpRuntime(args: ResolveOmpRuntimeArgs): OmpRuntimeResolution {
	if (args.envOverride && args.envOverride.trim() !== "") {
		try {
			if (statSync(args.envOverride).isFile()) {
				return { kind: "bundled", path: args.envOverride };
			}
		} catch {
			// Fall through: an env override that names a missing file is ignored,
			// matching the historical behavior (resolveBundledOmp skipped it).
		}
	}
	const pref = parseOmpRuntimePref(args.pref);
	if (pref.mode === "external") {
		const invalid = validateExternalOmpPath(pref.path);
		if (invalid) return { kind: "external", path: null, invalid };
		return { kind: "external", path: pref.path.trim() };
	}
	return { kind: "bundled", path: args.bundledPath };
}

export { resolveOmpCandidate };
