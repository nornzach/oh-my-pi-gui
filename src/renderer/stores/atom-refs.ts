import { create } from "zustand";
import type { RpcAtomRefInfo, RpcAtomRefsResult } from "../../shared/rpc-types";
import type { TabRpc } from "../lib/tab-rpc";

/** Retry unknown/transiently missing refs after a brief window so optimistic messages resolve once persisted. */
const MISS_RETRY_MS = 3_000;

interface SessionAtomRefsBucket {
	refs: Record<string, RpcAtomRefInfo>;
	attemptedAt: ReadonlyMap<string, number>;
}

interface AtomRefsStore {
	bySession: Record<string, SessionAtomRefsBucket>;
	setRefs: (sessionKey: string, refs: Record<string, RpcAtomRefInfo>, attemptedRefIds?: readonly string[]) => void;
	markAttempted: (sessionKey: string, refIds: readonly string[]) => void;
	invalidate: (sessionKey?: string) => void;
	clearForTab: (tabId: string) => void;
}

const inFlight = new Map<string, Promise<void>>();
const pendingRefs = new Map<string, Set<string>>();
const generations = new Map<string, number>();

function bumpGeneration(sessionKey?: string): void {
	if (!sessionKey) {
		for (const key of generations.keys()) {
			generations.set(key, (generations.get(key) ?? 0) + 1);
		}
		pendingRefs.clear();
		return;
	}
	generations.set(sessionKey, (generations.get(sessionKey) ?? 0) + 1);
	pendingRefs.delete(sessionKey);
}

export const useAtomRefsStore = create<AtomRefsStore>()(set => ({
	bySession: {},
	setRefs: (sessionKey, refs, attemptedRefIds = []) =>
		set(state => {
			const now = Date.now();
			const prev = state.bySession[sessionKey];
			const attemptedAt = new Map(prev?.attemptedAt);
			for (const key of Object.keys(refs)) attemptedAt.set(key, now);
			for (const refId of attemptedRefIds) attemptedAt.set(refId, now);
			return {
				bySession: {
					...state.bySession,
					[sessionKey]: { refs, attemptedAt },
				},
			};
		}),
	markAttempted: (sessionKey, refIds) =>
		set(state => {
			const now = Date.now();
			const prev = state.bySession[sessionKey];
			const attemptedAt = new Map(prev?.attemptedAt);
			for (const refId of refIds) attemptedAt.set(refId, now);
			return {
				bySession: {
					...state.bySession,
					[sessionKey]: { refs: prev?.refs ?? {}, attemptedAt },
				},
			};
		}),
	invalidate: sessionKey => {
		bumpGeneration(sessionKey);
		set(state => {
			if (!sessionKey) return { bySession: {} };
			if (!(sessionKey in state.bySession)) return state;
			const next = { ...state.bySession };
			delete next[sessionKey];
			return { bySession: next };
		});
	},
	clearForTab: tabId => {
		const prefix = `${tabId}:`;
		for (const key of [...generations.keys()]) {
			if (key.startsWith(prefix)) bumpGeneration(key);
		}
		set(state => {
			let changed = false;
			const next: Record<string, SessionAtomRefsBucket> = {};
			for (const [key, bucket] of Object.entries(state.bySession)) {
				if (key.startsWith(prefix)) changed = true;
				else next[key] = bucket;
			}
			return changed ? { bySession: next } : state;
		});
	},
}));

/**
 * Lazily fetch session atom references only when a rendered message contains a
 * wire reference not yet known for this `(tabId, sessionId)` bucket.
 */
export function ensureAtomRefLoaded(sessionKey: string, refId: string, rpc: TabRpc): void {
	const bucket = useAtomRefsStore.getState().bySession[sessionKey];
	if (bucket?.refs[refId]) return;
	const lastAttempt = bucket?.attemptedAt.get(refId);
	if (lastAttempt !== undefined && Date.now() - lastAttempt < MISS_RETRY_MS) return;

	let queued = pendingRefs.get(sessionKey);
	if (!queued) {
		queued = new Set();
		pendingRefs.set(sessionKey, queued);
	}
	queued.add(refId);
	if (inFlight.has(sessionKey)) return;

	const startGeneration = generations.get(sessionKey) ?? 0;
	const batch = [...queued];
	queued.clear();

	const task = (async () => {
		try {
			const res = await rpc.getAtomRefs();
			if ((generations.get(sessionKey) ?? 0) !== startGeneration) return;
			if (res.success) {
				const data = res.data as RpcAtomRefsResult | undefined;
				useAtomRefsStore.getState().setRefs(sessionKey, data?.refs ?? {}, batch);
			} else {
				useAtomRefsStore.getState().markAttempted(sessionKey, batch);
			}
		} catch {
			if ((generations.get(sessionKey) ?? 0) === startGeneration) {
				useAtomRefsStore.getState().markAttempted(sessionKey, batch);
			}
		} finally {
			inFlight.delete(sessionKey);
			// If another ref mounted while this fetch was in flight and isn't in the
			// fetched map yet, kick one follow-up fetch so it doesn't stall.
			const remaining = pendingRefs.get(sessionKey);
			if (remaining && remaining.size > 0 && (generations.get(sessionKey) ?? 0) === startGeneration) {
				const latest = useAtomRefsStore.getState().bySession[sessionKey];
				const unresolved = [...remaining].filter(id => !latest?.refs[id]);
				remaining.clear();
				if (unresolved[0]) ensureAtomRefLoaded(sessionKey, unresolved[0], rpc);
			}
		}
	})();
	inFlight.set(sessionKey, task);
}
