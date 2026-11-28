/**
 * The user-selectable omp runtime source. This shape is persisted as the
 * `prefs.ompRuntime` key and shared between the main process (which resolves
 * and spawns it) and the renderer (which edits it), so the parse lives in
 * shared. Only explicit sources exist — no probing, no fallback.
 */

export type OmpRuntimeMode = "bundled" | "external";

export interface OmpRuntimeConfig {
	mode: OmpRuntimeMode;
	/** Absolute path of the user's own omp binary; required when external. */
	path: string;
}

export const DEFAULT_OMP_RUNTIME: OmpRuntimeConfig = { mode: "bundled", path: "" };

/** Tolerant parse: unknown shapes degrade to the bundled default, never a crash. */
export function parseOmpRuntimePref(value: unknown): OmpRuntimeConfig {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return DEFAULT_OMP_RUNTIME;
	const raw = value as Record<string, unknown>;
	if (raw.mode !== "external") return DEFAULT_OMP_RUNTIME;
	return { mode: "external", path: typeof raw.path === "string" ? raw.path : "" };
}
