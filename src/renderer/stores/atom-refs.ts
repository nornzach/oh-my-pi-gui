import { create } from "zustand";
import type { RpcAtomRefInfo, RpcAtomRefsResult } from "../../shared/rpc-types";
import type { TabRpc } from "../lib/tab-rpc";

interface SessionAtomRefsBucket {
	refs: Record<string, RpcAtomRefInfo>;
	attempted: ReadonlySet<string>;
}

interface AtomRefsStore {
	bySession: Record<string, SessionAtomRefsBucket>;
	setRefs: (sessionKey: string, refs: Record<string, RpcAtomRefInfo>, attemptedRefId?: string) => void;
	markAttempted: (sessionKey: string, refId: string) => void;
	invalidate: (sessionKey?: string) => void;
}

const inFlight = new Map<string, Promise<void>>();

export const useAtomRefsStore = create<AtomRefsStore>()(set => ({
	bySession: {},
	setRefs: (sessionKey, refs, attemptedRefId) =>
		set(state => {
			const prev = state.bySession[sessionKey];
			const attempted = new Set(prev?.attempted);
			for (const key of Object.keys(refs)) attempted.add(key);
			if (attemptedRefId) attempted.add(attemptedRefId);
			return {
				bySession: {
					...state.bySession,
					[sessionKey]: { refs, attempted },
				},
			};
		}),
	markAttempted: (sessionKey, refId) =>
		set(state => {
			const prev = state.bySession[sessionKey];
			const attempted = new Set(prev?.attempted);
			attempted.add(refId);
			return {
				bySession: {
					...state.bySession,
					[sessionKey]: { refs: prev?.refs ?? {}, attempted },
				},
			};
		}),
	invalidate: sessionKey =>
		set(state => {
			if (!sessionKey) return { bySession: {} };
			if (!(sessionKey in state.bySession)) return state;
			const next = { ...state.bySession };
			delete next[sessionKey];
			return { bySession: next };
		}),
}));

/**
 * Lazily fetch session atom references only when a rendered message contains a
 * wire reference not yet known for this `(tabId, sessionId)` bucket.
 */
export function ensureAtomRefLoaded(sessionKey: string, refId: string, rpc: TabRpc): void {
	const bucket = useAtomRefsStore.getState().bySession[sessionKey];
	if (bucket?.refs[refId] || bucket?.attempted.has(refId)) return;
	if (inFlight.has(sessionKey)) return;
	const task = (async () => {
		try {
			const res = await rpc.getAtomRefs();
			if (res.success) {
				const data = res.data as RpcAtomRefsResult | undefined;
				useAtomRefsStore.getState().setRefs(sessionKey, data?.refs ?? {}, refId);
			} else {
				useAtomRefsStore.getState().markAttempted(sessionKey, refId);
			}
		} catch {
			useAtomRefsStore.getState().markAttempted(sessionKey, refId);
		} finally {
			inFlight.delete(sessionKey);
		}
	})();
	inFlight.set(sessionKey, task);
}
