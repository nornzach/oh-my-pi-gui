import { useCallback, useEffect, useRef, useState } from "react";
import type { SettingProvenance } from "../../shared/rpc-types";
import { useTabRpc } from "../lib/tab-rpc";
import { useSessionStore } from "../stores/session";
import { toast } from "../stores/toast";

export type LiveSettingsScope = "global" | "runtime";

export interface LiveSettingsHandle<T> {
	/** `null` until the first read lands (or while the sidecar is not ready). */
	config: T | null;
	/** True while a write is in flight. */
	saving: boolean;
	/** Paths among the watched settings that currently have a per-session (`runtime`) override. */
	overriddenPaths: string[];
	/** True when any watched setting has an active per-session (`runtime`) override. */
	overridden: boolean;
	/** Apply `set_setting` writes in order; resolves true only if every one succeeded. */
	write: (patch: Array<{ path: string; value: unknown }>, scopeOverride?: LiveSettingsScope) => Promise<boolean>;
	/** Clear all per-session (`runtime`) overrides across the watched paths. */
	resetOverrides: () => Promise<boolean>;
}

export interface LiveSettingsOptions {
	/** Default scope for writes; defaults to `"global"` when omitted. */
	scope?: LiveSettingsScope;
}

/**
 * Live agent settings for the focused task, read from `paths` through `parse`
 * (both module constants). Re-read on sidecar ready, session change and every
 * `config_update` push, so an edit made in Settings, the TUI or another window
 * shows up here without a reload. A failed write toasts `saveFailedTitle`.
 */
export function useLiveSettings<T>(
	paths: string[],
	parse: (values: Record<string, unknown> | undefined) => T,
	saveFailedTitle: string,
	options?: LiveSettingsOptions,
): LiveSettingsHandle<T> {
	const rpc = useTabRpc();
	const ready = useSessionStore(state => state.status) === "ready";
	const sessionId = useSessionStore(state => state.sessionId);
	const defaultScope = options?.scope;
	const [config, setConfig] = useState<T | null>(null);
	const [overriddenPaths, setOverriddenPaths] = useState<string[]>([]);
	const [saving, setSaving] = useState(false);
	const version = useRef(0);

	const read = useCallback(async () => {
		const mine = ++version.current;
		try {
			const response = await rpc.getSettings(paths);
			// A newer read, or a write that landed meanwhile, supersedes this one.
			if (mine !== version.current || !response.success) return;
			const data = response.data as
				| { values?: Record<string, unknown>; provenance?: Record<string, SettingProvenance> }
				| undefined;
			setConfig(parse(data?.values));
			const provenance = data?.provenance;
			const nextOverridden = provenance
				? paths.filter(settingPath => provenance[settingPath]?.layers?.includes("runtime") === true)
				: [];
			setOverriddenPaths(nextOverridden);
		} catch {
			// Unreadable settings leave the last known config in place.
		}
	}, [rpc, paths, parse]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a new session re-reads even when the sidecar stays ready
	useEffect(() => {
		if (!ready) {
			setConfig(null);
			setOverriddenPaths([]);
			return;
		}
		void read();
		return window.omp.events.onConfigUpdate(() => void read());
	}, [ready, sessionId, read]);

	const write = useCallback(
		async (patch: Array<{ path: string; value: unknown }>, scopeOverride?: LiveSettingsScope) => {
			const effectiveScope = scopeOverride ?? defaultScope;
			setSaving(true);
			try {
				for (const { path, value } of patch) {
					const response =
						effectiveScope !== undefined
							? await rpc.setSetting(path, value, effectiveScope)
							: await rpc.setSetting(path, value);
					if (!response.success) throw new Error(response.error);
				}
				return true;
			} catch (cause) {
				toast({ variant: "error", title: saveFailedTitle, message: String(cause) });
				return false;
			} finally {
				setSaving(false);
				await read();
			}
		},
		[rpc, read, saveFailedTitle, defaultScope],
	);

	const resetOverrides = useCallback(async () => {
		const targets = overriddenPaths.length > 0 ? overriddenPaths : paths;
		return await write(
			targets.map(path => ({ path, value: undefined })),
			"runtime",
		);
	}, [overriddenPaths, paths, write]);

	return { config, saving, overriddenPaths, overridden: overriddenPaths.length > 0, write, resetOverrides };
}
