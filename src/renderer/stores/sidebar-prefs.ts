/**
 * Sidebar presentation prefs: pinned workspaces/sessions, archived sessions,
 * explicit MRU access times, and workspace display aliases (rename). Persisted as one JSON blob
 * under the "sidebar" prefs key via window.omp.prefs (electron-store in main);
 * hydrate once at App mount. Recency bookkeeping writes fire-and-forget; the
 * pins, archive and aliases the user can SEE are optimistic writes that roll back when
 * the persist rejects, so a row never stays pinned across a restart.
 */
import { create } from "zustand";
import type { IpcSidebarPrefsBlob, IpcSidebarPrefsPatch } from "../../shared/ipc-types";
import { describeError } from "../lib/errors";
import { translate } from "../lib/i18n";
import { optimisticWrite } from "../lib/optimistic";
import { toast } from "./toast";

const PREFS_KEY = "sidebar";
let unsubscribeSidebarChanged: (() => void) | null = null;

interface SidebarPrefsBlob {
	registeredWorkspaces?: string[];
	pinnedGroups?: string[];
	pinnedSessions?: string[];
	/** Pinned top-left navigation item ids in display order; absent/null = built-in defaults (#67). */
	pinnedNavIds?: string[] | null;
	archivedSessions?: string[];
	groupAliases?: Record<string, string>;
	sessionTags?: Record<string, string[]>;
	workspaceLastUsed?: Record<string, number>;
	workspaceSort?: WorkspaceSort;
}

export const SESSION_TAG_PRESETS = ["bug", "feature", "review", "wip", "important"] as const;

export function normalizeSessionTag(raw: string): string {
	return raw.trim().toLowerCase().replace(/\s+/g, "-").slice(0, 24);
}

/** How the Recent section orders workspace groups; pinned groups stay first either way (#55). */
export type WorkspaceSort = "recent" | "name";

interface SidebarPrefsStore {
	registeredWorkspaces: string[];
	pinnedGroups: string[];
	pinnedSessions: string[];
	/** Pinned top-left navigation ids; null uses the built-in default split (#67). */
	pinnedNavIds: string[] | null;
	/** Session files hidden from the lanes and listed under "Archived". */
	archivedSessions: string[];
	groupAliases: Record<string, string>;
	sessionTags: Record<string, string[]>;
	workspaceLastUsed: Record<string, number>;
	workspaceSort: WorkspaceSort;
	hydrated: boolean;
	hydrate: () => Promise<void>;
	addWorkspace: (cwd: string) => Promise<void>;
	/** Drop a registered project from the list; session files on disk are untouched. */
	removeWorkspace: (cwd: string) => Promise<void>;
	toggleGroupPin: (cwd: string) => Promise<void>;
	toggleSessionPin: (path: string) => Promise<void>;
	toggleSessionTag: (path: string, tag: string) => Promise<void>;
	setSessionTags: (path: string, tags: readonly string[]) => Promise<void>;
	setSessionsArchived: (paths: readonly string[], archived: boolean) => Promise<void>;
	/** Drop deleted session files from the pinned and archived lists. */
	forgetSessions: (paths: readonly string[]) => void;
	/** Move pins and archive marks from files no longer listed to the sessions that carry them on. */
	inheritSessions: (heirs: ReadonlyMap<string, string>) => void;
	setGroupAlias: (cwd: string, alias: string | null) => Promise<void>;
	setWorkspaceSort: (sort: WorkspaceSort) => Promise<void>;
	setPinnedNavIds: (ids: string[] | null) => Promise<void>;
	touchWorkspace: (cwd: string) => void;
	reset: () => void;
}

const MAX_RECENT_WORKSPACES = 100;

function validRecencyMap(value: unknown): Record<string, number> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const result: Record<string, number> = {};
	for (const [key, timestamp] of Object.entries(value)) {
		if (key && typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) {
			result[key] = timestamp;
		}
	}
	return result;
}

function nextTimestamp(map: Record<string, number>): number {
	let latest = 0;
	for (const value of Object.values(map)) latest = Math.max(latest, value);
	return Math.max(Date.now(), latest + 1);
}

function touchedMap(
	current: Record<string, number>,
	key: string,
	timestamp: number,
	limit: number,
): Record<string, number> {
	const entries = Object.entries({ ...current, [key]: timestamp }).sort((a, b) => b[1] - a[1]);
	return Object.fromEntries(entries.slice(0, limit));
}

function validTagsMap(value: unknown): Record<string, string[]> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const result: Record<string, string[]> = {};
	for (const [key, tags] of Object.entries(value)) {
		if (!key || !Array.isArray(tags)) continue;
		const clean = [
			...new Set(
				tags
					.filter((t): t is string => typeof t === "string")
					.map(normalizeSessionTag)
					.filter(Boolean),
			),
		];
		if (clean.length > 0) result[key] = clean;
	}
	return result;
}

function prefsBlob(state: SidebarPrefsStore): SidebarPrefsBlob {
	return {
		registeredWorkspaces: state.registeredWorkspaces,
		pinnedGroups: state.pinnedGroups,
		pinnedSessions: state.pinnedSessions,
		...(state.pinnedNavIds !== null ? { pinnedNavIds: state.pinnedNavIds } : {}),
		archivedSessions: state.archivedSessions,
		groupAliases: state.groupAliases,
		sessionTags: state.sessionTags,
		workspaceLastUsed: state.workspaceLastUsed,
		workspaceSort: state.workspaceSort,
	};
}

function normalizeSidebarBlob(
	blob: Partial<IpcSidebarPrefsBlob> | SidebarPrefsBlob | null | undefined,
): Pick<
	SidebarPrefsStore,
	| "registeredWorkspaces"
	| "pinnedGroups"
	| "pinnedSessions"
	| "pinnedNavIds"
	| "archivedSessions"
	| "groupAliases"
	| "sessionTags"
	| "workspaceLastUsed"
	| "workspaceSort"
> {
	return {
		registeredWorkspaces: Array.isArray(blob?.registeredWorkspaces)
			? [...new Set(blob.registeredWorkspaces.filter(path => typeof path === "string" && path.length > 0))]
			: [],
		pinnedGroups: Array.isArray(blob?.pinnedGroups) ? blob.pinnedGroups : [],
		pinnedSessions: Array.isArray(blob?.pinnedSessions) ? blob.pinnedSessions : [],
		pinnedNavIds: Array.isArray(blob?.pinnedNavIds)
			? [...new Set(blob.pinnedNavIds.filter((id): id is string => typeof id === "string" && id.length > 0))]
			: null,
		archivedSessions: Array.isArray(blob?.archivedSessions) ? blob.archivedSessions : [],
		groupAliases: blob?.groupAliases && typeof blob.groupAliases === "object" ? blob.groupAliases : {},
		sessionTags: validTagsMap(blob?.sessionTags),
		workspaceLastUsed: validRecencyMap(blob?.workspaceLastUsed),
		workspaceSort: blob?.workspaceSort === "name" ? "name" : "recent",
	};
}

/** Recency/cleanup bookkeeping: fire-and-forget atomic patch (or fallback full write). */
function persistPatchFireAndForget(
	patch: IpcSidebarPrefsPatch,
	get: () => SidebarPrefsStore,
	set: (partial: Partial<SidebarPrefsStore>) => void,
): void {
	void writePrefsPatch(patch, get, set);
}

async function writePrefsPatch(
	patch: IpcSidebarPrefsPatch,
	get: () => SidebarPrefsStore,
	set: (partial: Partial<SidebarPrefsStore>) => void,
): Promise<{ success: boolean; error?: string }> {
	try {
		const patchSidebar = window.omp?.prefs?.patchSidebar;
		if (typeof patchSidebar === "function") {
			const updated = await patchSidebar(patch);
			if (updated && typeof updated === "object") {
				set(normalizeSidebarBlob(updated));
			}
			return { success: true };
		}
		await window.omp.prefs.set(PREFS_KEY, prefsBlob(get()));
		return { success: true };
	} catch (cause) {
		return { success: false, error: describeError(cause) };
	}
}

export const useSidebarPrefs = create<SidebarPrefsStore>()((set, get) => ({
	registeredWorkspaces: [],
	pinnedGroups: [],
	pinnedSessions: [],
	pinnedNavIds: null,
	archivedSessions: [],
	groupAliases: {},
	sessionTags: {},
	workspaceLastUsed: {},
	workspaceSort: "recent",
	hydrated: false,

	hydrate: async () => {
		if (get().hydrated) return;
		if (!unsubscribeSidebarChanged && typeof window.omp?.prefs?.onSidebarPrefsChanged === "function") {
			unsubscribeSidebarChanged = window.omp.prefs.onSidebarPrefsChanged(blob => {
				set({ ...normalizeSidebarBlob(blob), hydrated: true });
			});
		}
		try {
			const blob = (await window.omp.prefs.get(PREFS_KEY)) as SidebarPrefsBlob | null | undefined;
			set({
				...normalizeSidebarBlob(blob),
				hydrated: true,
			});
		} catch {
			set({ hydrated: true });
		}
	},

	addWorkspace: async cwd => {
		if (!cwd || get().registeredWorkspaces.includes(cwd)) return;
		await optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => ({ registeredWorkspaces: [...state.registeredWorkspaces, cwd] }),
			persist: () => writePrefsPatch({ op: "addWorkspace", cwd }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("titlebar.openProjectFailed"), message }),
		});
	},

	removeWorkspace: async cwd => {
		const current = get();
		if (
			!current.registeredWorkspaces.includes(cwd) &&
			!current.pinnedGroups.includes(cwd) &&
			!(cwd in current.groupAliases)
		) {
			return;
		}
		await optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => ({
				registeredWorkspaces: state.registeredWorkspaces.filter(item => item !== cwd),
				pinnedGroups: state.pinnedGroups.filter(item => item !== cwd),
				groupAliases: Object.fromEntries(Object.entries(state.groupAliases).filter(([key]) => key !== cwd)),
			}),
			persist: () => writePrefsPatch({ op: "removeWorkspace", cwd }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.removeWorkspaceFailed"), message }),
		});
	},

	toggleGroupPin: cwd =>
		optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => ({
				pinnedGroups: state.pinnedGroups.includes(cwd)
					? state.pinnedGroups.filter(item => item !== cwd)
					: [...state.pinnedGroups, cwd],
			}),
			persist: () => writePrefsPatch({ op: "toggleGroupPin", cwd }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.pinFailed"), message }),
		}),

	toggleSessionPin: path =>
		optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => ({
				pinnedSessions: state.pinnedSessions.includes(path)
					? state.pinnedSessions.filter(item => item !== path)
					: [...state.pinnedSessions, path],
			}),
			persist: () => writePrefsPatch({ op: "toggleSessionPin", path }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.pinFailed"), message }),
		}),

	toggleSessionTag: (path, rawTag) => {
		const tag = normalizeSessionTag(rawTag);
		if (!path || !tag) return Promise.resolve();
		return optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => {
				const existing = state.sessionTags[path] ?? [];
				const next = existing.includes(tag) ? existing.filter(t => t !== tag) : [...existing, tag];
				const sessionTags = { ...state.sessionTags };
				if (next.length > 0) sessionTags[path] = next;
				else delete sessionTags[path];
				return { sessionTags };
			},
			persist: () => writePrefsPatch({ op: "toggleSessionTag", path, tag }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.tagFailed"), message }),
		});
	},

	setSessionTags: (path, rawTags) => {
		if (!path) return Promise.resolve();
		const clean = [...new Set(rawTags.map(normalizeSessionTag).filter(Boolean))];
		return optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => {
				const sessionTags = { ...state.sessionTags };
				if (clean.length > 0) sessionTags[path] = clean;
				else delete sessionTags[path];
				return { sessionTags };
			},
			persist: () => writePrefsPatch({ op: "setSessionTags", path, tags: clean }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.tagFailed"), message }),
		});
	},

	setSessionsArchived: (paths, archived) =>
		optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => {
				const changed = new Set(paths);
				const rest = state.archivedSessions.filter(path => !changed.has(path));
				return { archivedSessions: archived ? [...rest, ...changed] : rest };
			},
			persist: () => writePrefsPatch({ op: "setSessionsArchived", paths: [...paths], archived }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.archiveFailed"), message }),
		}),

	forgetSessions: paths => {
		const gone = new Set(paths);
		const state = get();
		const hasTagged = paths.some(path => path in state.sessionTags);
		if (
			!state.pinnedSessions.some(path => gone.has(path)) &&
			!state.archivedSessions.some(path => gone.has(path)) &&
			!hasTagged
		) {
			return;
		}
		const sessionTags = { ...state.sessionTags };
		for (const path of gone) delete sessionTags[path];
		set({
			pinnedSessions: state.pinnedSessions.filter(path => !gone.has(path)),
			archivedSessions: state.archivedSessions.filter(path => !gone.has(path)),
			sessionTags,
		});
		persistPatchFireAndForget({ op: "forgetSessions", paths: [...paths] }, get, set);
	},

	inheritSessions: heirs => {
		const state = get();
		const hasTagHeir = Object.keys(state.sessionTags).some(path => heirs.has(path));
		if (
			!state.pinnedSessions.some(path => heirs.has(path)) &&
			!state.archivedSessions.some(path => heirs.has(path)) &&
			!hasTagHeir
		) {
			return;
		}
		const inherited = (paths: readonly string[]) => [...new Set(paths.map(path => heirs.get(path) ?? path))];
		const sessionTags = { ...state.sessionTags };
		for (const [oldPath, newPath] of heirs.entries()) {
			const moved = sessionTags[oldPath];
			if (!moved) continue;
			sessionTags[newPath] = [...new Set([...(sessionTags[newPath] ?? []), ...moved])];
			delete sessionTags[oldPath];
		}
		set({
			pinnedSessions: inherited(state.pinnedSessions),
			archivedSessions: inherited(state.archivedSessions),
			sessionTags,
		});
		persistPatchFireAndForget({ op: "inheritSessions", heirs: Object.fromEntries(heirs.entries()) }, get, set);
	},

	setGroupAlias: (cwd, alias) => {
		const normalizedAlias = alias?.trim() ? alias.trim() : null;
		return optimisticWrite({
			store: { getState: get, setState: set },
			mutate: state => {
				const groupAliases = { ...state.groupAliases };
				if (normalizedAlias) groupAliases[cwd] = normalizedAlias;
				else delete groupAliases[cwd];
				return { groupAliases };
			},
			persist: () => writePrefsPatch({ op: "setGroupAlias", cwd, alias: normalizedAlias }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.renameFailed"), message }),
		});
	},

	setWorkspaceSort: sort =>
		optimisticWrite({
			store: { getState: get, setState: set },
			mutate: () => ({ workspaceSort: sort }),
			persist: () => writePrefsPatch({ op: "setWorkspaceSort", sort }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.sort.failed"), message }),
		}),

	setPinnedNavIds: ids =>
		optimisticWrite({
			store: { getState: get, setState: set },
			mutate: () => ({ pinnedNavIds: ids }),
			persist: () => writePrefsPatch({ op: "setPinnedNavIds", ids }, get, set),
			onFailure: message => toast({ variant: "error", title: translate("sidebar.pinFailed"), message }),
		}),

	touchWorkspace: cwd => {
		if (!cwd) return;
		const state = get();
		const timestamp = nextTimestamp(state.workspaceLastUsed);
		set({ workspaceLastUsed: touchedMap(state.workspaceLastUsed, cwd, timestamp, MAX_RECENT_WORKSPACES) });
		persistPatchFireAndForget({ op: "touchWorkspace", cwd, timestamp }, get, set);
	},

	reset: () => {
		unsubscribeSidebarChanged?.();
		unsubscribeSidebarChanged = null;
		set({
			registeredWorkspaces: [],
			pinnedGroups: [],
			pinnedSessions: [],
			pinnedNavIds: null,
			archivedSessions: [],
			groupAliases: {},
			sessionTags: {},
			workspaceLastUsed: {},
			workspaceSort: "recent",
			hydrated: false,
		});
	},
}));
