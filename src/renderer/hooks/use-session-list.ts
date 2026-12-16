import { useCallback, useEffect, useState } from "react";
import type { SessionInfo } from "../../shared/ipc-types";
import { describeError } from "../lib/errors";

type SessionScope = "local" | "global";

interface SessionListResult {
	sessions: SessionInfo[];
	isLoading: boolean;
	/** Set when the last read failed; an empty list must not claim "nothing here". */
	error: string | null;
	refresh: (showSpinner?: boolean) => void;
	deleteSession: (path: string) => Promise<void>;
	renameSession: (path: string, name: string) => Promise<void>;
}

interface ScopeSnapshot {
	sessions: SessionInfo[];
	isLoading: boolean;
	error: string | null;
}

interface ScopeEntry {
	snapshot: ScopeSnapshot;
	firstLoadDone: boolean;
	latestRead: number;
	debounceTimer: number | undefined;
	dirtyWhileHidden: boolean;
	listeners: Set<() => void>;
	unsubscribeEvents: (() => void) | null;
	onVisibilityChange: (() => void) | null;
}

const scopes = new Map<SessionScope, ScopeEntry>();

function sameSessionList(a: SessionInfo[], b: SessionInfo[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const left = a[i];
		const right = b[i];
		if (
			!left ||
			!right ||
			left.path !== right.path ||
			left.id !== right.id ||
			left.title !== right.title ||
			left.cwd !== right.cwd ||
			left.created !== right.created ||
			left.modified !== right.modified ||
			left.messageCount !== right.messageCount ||
			left.size !== right.size ||
			left.status !== right.status ||
			left.kind !== right.kind ||
			left.parentSessionPath !== right.parentSessionPath ||
			left.forkTrigger !== right.forkTrigger ||
			left.forkedAt !== right.forkedAt ||
			left.branchOf !== right.branchOf ||
			left.continuationOf !== right.continuationOf ||
			left.subagent !== right.subagent ||
			left.subagentHandle !== right.subagentHandle ||
			left.model !== right.model ||
			left.firstMessage !== right.firstMessage
		) {
			return false;
		}
	}
	return true;
}

function getOrCreateScope(scope: SessionScope): ScopeEntry {
	let entry = scopes.get(scope);
	if (!entry) {
		entry = {
			snapshot: { sessions: [], isLoading: true, error: null },
			firstLoadDone: false,
			latestRead: 0,
			debounceTimer: undefined,
			dirtyWhileHidden: false,
			listeners: new Set(),
			unsubscribeEvents: null,
			onVisibilityChange: null,
		};
		scopes.set(scope, entry);
	}
	return entry;
}

function emitScope(entry: ScopeEntry): void {
	for (const listener of entry.listeners) listener();
}

function refreshScope(scope: SessionScope, showSpinner = false): void {
	const entry = getOrCreateScope(scope);
	entry.dirtyWhileHidden = false;
	const nextLoading = showSpinner && !entry.firstLoadDone ? true : entry.snapshot.isLoading;
	if (nextLoading !== entry.snapshot.isLoading || entry.snapshot.error !== null) {
		entry.snapshot = { ...entry.snapshot, isLoading: nextLoading, error: null };
		emitScope(entry);
	}
	const read = ++entry.latestRead;
	window.omp.sessions
		.list(scope)
		.then(list => {
			if (read !== entry.latestRead || scopes.get(scope) !== entry) return;
			entry.firstLoadDone = true;
			const nextSessions = sameSessionList(entry.snapshot.sessions, list) ? entry.snapshot.sessions : list;
			if (
				nextSessions === entry.snapshot.sessions &&
				entry.snapshot.isLoading === false &&
				entry.snapshot.error === null
			) {
				return;
			}
			entry.snapshot = { sessions: nextSessions, isLoading: false, error: null };
			emitScope(entry);
		})
		.catch(cause => {
			if (read !== entry.latestRead || scopes.get(scope) !== entry) return;
			entry.snapshot = { ...entry.snapshot, error: describeError(cause), isLoading: false };
			emitScope(entry);
		});
}

function attachScope(scope: SessionScope, listener: () => void): () => void {
	const entry = getOrCreateScope(scope);
	const isFirst = entry.listeners.size === 0;
	entry.listeners.add(listener);

	if (isFirst) {
		refreshScope(scope, true);
		entry.unsubscribeEvents = window.omp.events.onSessionsChanged(() => {
			if (typeof document !== "undefined" && document.hidden) {
				entry.dirtyWhileHidden = true;
				return;
			}
			window.clearTimeout(entry.debounceTimer);
			entry.debounceTimer = window.setTimeout(() => refreshScope(scope), 350);
		});
		if (typeof document !== "undefined") {
			let wasHidden = document.hidden;
			entry.onVisibilityChange = () => {
				if (document.hidden) {
					wasHidden = true;
					if (entry.debounceTimer !== undefined) {
						window.clearTimeout(entry.debounceTimer);
						entry.debounceTimer = undefined;
						entry.dirtyWhileHidden = true;
					}
					return;
				}
				if (wasHidden || entry.dirtyWhileHidden) {
					wasHidden = false;
					entry.dirtyWhileHidden = false;
					refreshScope(scope);
				}
			};
			document.addEventListener("visibilitychange", entry.onVisibilityChange);
		}
	}

	return () => {
		entry.listeners.delete(listener);
		if (entry.listeners.size === 0) {
			window.clearTimeout(entry.debounceTimer);
			entry.debounceTimer = undefined;
			entry.unsubscribeEvents?.();
			entry.unsubscribeEvents = null;
			if (entry.onVisibilityChange && typeof document !== "undefined") {
				document.removeEventListener("visibilitychange", entry.onVisibilityChange);
				entry.onVisibilityChange = null;
			}
			scopes.delete(scope);
		}
	};
}

/**
 * Fetches and subscribes to session list changes.
 *
 * Shared per-scope cache across all mounted consumers (Sidebar, TabBar,
 * TitleBar, SessionFolders, SplitWorkspace, useTraySync) so background
 * session-file appends trigger ONE debounced IPC read instead of N duplicates,
 * pause while the window is hidden, and preserve array identity when unchanged.
 */
export function useSessionList(scope: SessionScope = "local"): SessionListResult {
	const [snapshot, setSnapshot] = useState<ScopeSnapshot>(() => {
		const existing = scopes.get(scope);
		return existing ? existing.snapshot : { sessions: [], isLoading: true, error: null };
	});

	useEffect(() => {
		const sync = () => {
			const current = scopes.get(scope);
			if (current) setSnapshot(current.snapshot);
		};
		const detach = attachScope(scope, sync);
		sync();
		return detach;
	}, [scope]);

	const refresh = useCallback(
		(showSpinner = false) => {
			refreshScope(scope, showSpinner);
		},
		[scope],
	);

	const deleteSession = useCallback(async (path: string) => {
		await window.omp.sessions.delete(path);
		// Remove the row immediately across all scopes, then reconcile authoritatively.
		for (const [entryScope, entry] of scopes) {
			const filtered = entry.snapshot.sessions.filter(session => session.path !== path);
			if (filtered.length !== entry.snapshot.sessions.length) {
				entry.snapshot = { ...entry.snapshot, sessions: filtered };
				emitScope(entry);
			}
			refreshScope(entryScope);
		}
	}, []);

	const renameSession = useCallback(async (path: string, name: string) => {
		await window.omp.sessions.rename(path, name);
		for (const [entryScope, entry] of scopes) {
			let touched = false;
			const updated = entry.snapshot.sessions.map(session => {
				if (session.path !== path) return session;
				touched = true;
				return { ...session, title: name };
			});
			if (touched) {
				entry.snapshot = { ...entry.snapshot, sessions: updated };
				emitScope(entry);
			}
			refreshScope(entryScope);
		}
	}, []);

	return {
		sessions: snapshot.sessions,
		isLoading: snapshot.isLoading,
		error: snapshot.error,
		refresh,
		deleteSession,
		renameSession,
	};
}
