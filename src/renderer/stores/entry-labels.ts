/**
 * Per-session transcript entry bookmarks/labels synced with Core's
 * `set_entry_label` and `get_session_tree` RPCs.
 */
import { create } from "zustand";
import type { RpcSessionTreeResult } from "../../shared/rpc-types";
import type { TabRpc } from "../lib/tab-rpc";

interface EntryLabelsStore {
	bySession: Record<string, Record<string, string>>;
	loaded: Record<string, boolean>;
	setAll: (sessionKey: string, labels: Record<string, string>) => void;
	setOne: (sessionKey: string, entryId: string, label: string | undefined) => number;
	commitOne: (sessionKey: string, entryId: string, seq: number) => void;
	rollbackOne: (
		sessionKey: string,
		entryId: string,
		seq: number,
		previous: string | undefined,
		priorPending: { value: string | undefined; seq: number } | undefined,
	) => void;
	clearSession: (sessionKey: string) => void;
}

const MAX_CACHED_SESSIONS = 40;
/** Monotonic sequence for in-flight writes so out-of-order responses never clobber newer edits. */
let nextMutationSeq = 0;
/** LRU session order for bounded memory usage across long desktop sessions. */
const sessionOrder: string[] = [];
/** In-flight local edits recorded per session so concurrent hydrations cannot overwrite pending writes. */
const pendingMutations = new Map<string, Map<string, { value: string | undefined; seq: number }>>();

function touchSessionOrder(
	sessionKey: string,
	bySession: Record<string, Record<string, string>>,
	loaded: Record<string, boolean>,
): { bySession: Record<string, Record<string, string>>; loaded: Record<string, boolean> } {
	const existingIndex = sessionOrder.indexOf(sessionKey);
	if (existingIndex >= 0) sessionOrder.splice(existingIndex, 1);
	sessionOrder.push(sessionKey);
	if (sessionOrder.length <= MAX_CACHED_SESSIONS) return { bySession, loaded };
	const nextBySession = { ...bySession };
	const nextLoaded = { ...loaded };
	while (sessionOrder.length > MAX_CACHED_SESSIONS) {
		const evicted = sessionOrder.shift();
		if (!evicted || evicted === sessionKey) continue;
		pendingMutations.delete(evicted);
		delete nextBySession[evicted];
		delete nextLoaded[evicted];
	}
	return { bySession: nextBySession, loaded: nextLoaded };
}

export const useEntryLabelsStore = create<EntryLabelsStore>()(set => ({
	bySession: {},
	loaded: {},
	setAll: (sessionKey, labels) =>
		set(state => {
			const merged = { ...labels };
			const pending = pendingMutations.get(sessionKey);
			if (pending) {
				for (const [entryId, entry] of pending) {
					if (entry.value) merged[entryId] = entry.value;
					else delete merged[entryId];
				}
			}
			const trimmed = touchSessionOrder(
				sessionKey,
				{ ...state.bySession, [sessionKey]: merged },
				{ ...state.loaded, [sessionKey]: true },
			);
			return trimmed;
		}),
	setOne: (sessionKey, entryId, label) => {
		const seq = ++nextMutationSeq;
		set(state => {
			const normalized = label && label.trim().length > 0 ? label.trim() : undefined;
			let sessionMutations = pendingMutations.get(sessionKey);
			if (!sessionMutations) {
				sessionMutations = new Map();
				pendingMutations.set(sessionKey, sessionMutations);
			}
			sessionMutations.set(entryId, { value: normalized, seq });
			const next = { ...(state.bySession[sessionKey] ?? {}) };
			if (normalized) next[entryId] = normalized;
			else delete next[entryId];
			return touchSessionOrder(sessionKey, { ...state.bySession, [sessionKey]: next }, state.loaded);
		});
		return seq;
	},
	commitOne: (sessionKey, entryId, seq) => {
		const sessionMutations = pendingMutations.get(sessionKey);
		if (!sessionMutations || sessionMutations.get(entryId)?.seq !== seq) return;
		sessionMutations.delete(entryId);
		if (sessionMutations.size === 0) pendingMutations.delete(sessionKey);
	},
	rollbackOne: (sessionKey, entryId, seq, previous, priorPending) =>
		set(state => {
			const sessionMutations = pendingMutations.get(sessionKey);
			// If a newer write already superseded this failed attempt, leave it untouched.
			if (!sessionMutations || sessionMutations.get(entryId)?.seq !== seq) return state;
			if (priorPending) {
				sessionMutations.set(entryId, priorPending);
			} else {
				sessionMutations.delete(entryId);
				if (sessionMutations.size === 0) pendingMutations.delete(sessionKey);
			}
			const next = { ...(state.bySession[sessionKey] ?? {}) };
			if (previous) next[entryId] = previous;
			else delete next[entryId];
			return {
				bySession: { ...state.bySession, [sessionKey]: next },
			};
		}),
	clearSession: sessionKey =>
		set(state => {
			pendingMutations.delete(sessionKey);
			const idx = sessionOrder.indexOf(sessionKey);
			if (idx >= 0) sessionOrder.splice(idx, 1);
			const bySession = { ...state.bySession };
			const loaded = { ...state.loaded };
			delete bySession[sessionKey];
			delete loaded[sessionKey];
			return { bySession, loaded };
		}),
}));

const inflight = new Set<string>();

/** Hydrate existing session entry labels once per session key from `get_session_tree`. */
export function ensureSessionLabelsLoaded(sessionKey: string, rpc: Pick<TabRpc, "getSessionTree">): void {
	if (!sessionKey || sessionKey.endsWith(":none")) return;
	if (useEntryLabelsStore.getState().loaded[sessionKey] || inflight.has(sessionKey)) return;
	if (typeof rpc.getSessionTree !== "function") return;
	inflight.add(sessionKey);
	void rpc
		.getSessionTree()
		.then(response => {
			if (!response.success || !response.data) return;
			const data = response.data as RpcSessionTreeResult;
			const labels: Record<string, string> = {};
			if (Array.isArray(data.tree)) {
				for (const node of data.tree) {
					if (typeof node.entryId === "string" && typeof node.label === "string" && node.label.trim()) {
						labels[node.entryId] = node.label.trim();
					}
				}
			}
			useEntryLabelsStore.getState().setAll(sessionKey, labels);
		})
		.catch(() => {})
		.finally(() => {
			inflight.delete(sessionKey);
		});
}

/** Persist one entry label via `set_entry_label`, clearing pending state on success or rolling back on failure. */
export async function saveEntryLabel(
	sessionKey: string,
	entryId: string,
	label: string | undefined,
	rpc: Pick<TabRpc, "setEntryLabel">,
): Promise<boolean> {
	const priorPending = pendingMutations.get(sessionKey)?.get(entryId);
	const previous = useEntryLabelsStore.getState().bySession[sessionKey]?.[entryId];
	const normalized = label?.trim() || undefined;
	const seq = useEntryLabelsStore.getState().setOne(sessionKey, entryId, normalized);
	try {
		const response = await rpc.setEntryLabel(entryId, normalized);
		if (!response.success) {
			useEntryLabelsStore.getState().rollbackOne(sessionKey, entryId, seq, previous, priorPending);
			return false;
		}
		useEntryLabelsStore.getState().commitOne(sessionKey, entryId, seq);
		return true;
	} catch {
		useEntryLabelsStore.getState().rollbackOne(sessionKey, entryId, seq, previous, priorPending);
		return false;
	}
}
