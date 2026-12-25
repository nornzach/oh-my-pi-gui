/**
 * Side-question store: the GUI's view of this session's `/btw` topics.
 *
 * `get_btw_history` is the only snapshot source; `btw_delta` / `btw_record`
 * frames stream while a question runs. The TUI and the GUI share the same
 * session-local history, so a topic started in either host is visible here.
 * The modal (`BtwDialog`) and the drawer panel (`BtwPanel`) read this one
 * store, which keeps a question started in either surface visible in both.
 */
import { createStore } from "zustand/vanilla";
import {
	type BtwHistoryRecord,
	type BtwHistoryTurn,
	getBtwLatestTurn,
	type ImageContent,
	type RpcBtwAsideState,
	type RpcBtwFrame,
} from "../../shared/rpc-types";
import { describeError } from "../lib/errors";
import { translate } from "../lib/i18n";
import { activeTabCommand, createScopedStoreHook, type TabCommand } from "./session-runtime-context";

export interface BtwStore {
	/** Newest first, exactly as the sidecar returns them. */
	records: BtwHistoryRecord[];
	selectedId: string | null;
	/** Record completed in this process; `btw_branch` only promotes that one. */
	branchableId: string | null;
	/** Turn keys (`${recordId}:${latestCreatedAt}`) already steered into the main conversation. */
	steeredKeys: ReadonlySet<string>;
	/** Active/recent mid-turn aside cards (`steeringTarget: aside`). */
	asides: RpcBtwAsideState[];
	/** Unjudged aside messages returned to the composer when main stopped/errored. */
	pendingRestores: ReadonlyArray<{ text: string; images?: ImageContent[] }>;
	/** A `btw` request is starting (the answer streams after it resolves). */
	pending: boolean;
	loading: boolean;
	error: string | null;
	refresh: () => Promise<void>;
	select: (id: string | null) => void;
	ask: (question: string, recordId?: string, images?: ImageContent[]) => Promise<BtwHistoryRecord>;
	cancel: (recordId: string) => Promise<void>;
	branch: () => Promise<{ cancelled?: boolean }>;
	/** Send topic `recordId`'s steering prompt to the main session; false when the session refused it. */
	inject: (recordId: string) => Promise<{ sent: boolean; reason?: string }>;
	/** Send the full completed `/btw` conversation of `recordId` as a steer prompt into the main session. */
	steer: (recordId: string) => Promise<{ sent: boolean; reason?: string }>;
	dismissAside: (asideId: string) => void;
	stageAside: (aside: RpcBtwAsideState) => void;
	unstageAside: (asideId: string) => void;
	clearSettledAsides: () => void;
	consumePendingRestores: () => ReadonlyArray<{ text: string; images?: ImageContent[] }>;
	applyFrame: (frame: RpcBtwFrame) => void;
	reset: () => void;
}

function patchLatestTurn(record: BtwHistoryRecord, patch: Partial<BtwHistoryTurn>): BtwHistoryRecord {
	const followUps = record.followUps;
	if (!followUps || followUps.length === 0) return { ...record, ...patch };
	const last = followUps.length - 1;
	return {
		...record,
		followUps: [...followUps.slice(0, last), { ...followUps[last]!, ...patch }],
	};
}

/** Replace a record in place; a new topic goes to the front (newest-first list). */
function upsertRecord(records: readonly BtwHistoryRecord[], record: BtwHistoryRecord): BtwHistoryRecord[] {
	const index = records.findIndex(candidate => candidate.id === record.id);
	if (index === -1) return [record, ...records];
	const next = records.slice();
	next[index] = record;
	return next;
}

/**
 * Reconcile a snapshot or a late `btw` response with the live record.
 * - A newer turn (follow-up) is authoritative even when the local turn is done.
 * - For the same turn, a terminal state beats a stale `running` snapshot, and
 *   while both are running the fresher answer keeps the tokens already streamed.
 */
function mergeRecord(local: BtwHistoryRecord | undefined, incoming: BtwHistoryRecord): BtwHistoryRecord {
	if (!local) return incoming;
	const localLatest = getBtwLatestTurn(local);
	const incomingLatest = getBtwLatestTurn(incoming);
	if (incomingLatest.createdAt !== localLatest.createdAt) {
		return incomingLatest.createdAt > localLatest.createdAt ? incoming : local;
	}
	const localRunning = localLatest.status === "running";
	const incomingRunning = incomingLatest.status === "running";
	if (!localRunning && incomingRunning) return local;
	if (localRunning && !incomingRunning) return incoming;
	return localLatest.updatedAt > incomingLatest.updatedAt ? local : incoming;
}

const INITIAL = {
	records: [] as BtwHistoryRecord[],
	selectedId: null as string | null,
	branchableId: null as string | null,
	steeredKeys: new Set<string>() as ReadonlySet<string>,
	asides: [] as RpcBtwAsideState[],
	pendingRestores: [] as ReadonlyArray<{ text: string; images?: ImageContent[] }>,
	pending: false,
	loading: false,
	error: null as string | null,
};

export function createBtwStore(command: TabCommand = activeTabCommand) {
	/** Invalidates stale `get_btw_history` responses inside this tab runtime. */
	let refreshVersion = 0;
	/** Invalidates in-flight mutations (`ask`, `steer`, `branch`, `cancel`) across `reset()`. */
	let resetVersion = 0;
	return createStore<BtwStore>()((set, get) => ({
		...INITIAL,
		refresh: async () => {
			const version = ++refreshVersion;
			set({ loading: true, error: null });
			try {
				const response = await command({ type: "get_btw_history" }, 30_000);
				if (version !== refreshVersion) return;
				if (!response.success) throw new Error(response.error);
				const records = (response.data as { records?: BtwHistoryRecord[] } | undefined)?.records;
				if (!Array.isArray(records)) throw new Error("Malformed /btw history response");
				set(state => {
					const local = new Map(state.records.map(record => [record.id, record]));
					const merged = records.map(record => mergeRecord(local.get(record.id), record));
					// A topic started or finished while the snapshot was read can be
					// missing from it. Keep the local copy instead of blanking the
					// drawer / losing the answer the user just watched.
					const incoming = new Set(records.map(record => record.id));
					for (const record of local.values()) {
						if (!incoming.has(record.id)) merged.push(record);
					}
					merged.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
					return {
						records: merged,
						loading: false,
						error: null,
						selectedId: merged.some(record => record.id === state.selectedId)
							? state.selectedId
							: (merged[0]?.id ?? null),
						branchableId:
							state.branchableId && merged.some(record => record.id === state.branchableId)
								? state.branchableId
								: null,
					};
				});
			} catch (cause) {
				if (version === refreshVersion) set({ loading: false, error: describeError(cause) });
			}
		},
		select: id => set({ selectedId: id }),
		ask: async (question, recordId, images) => {
			if (get().pending) throw new Error("A side question is already starting");
			const sessionVersion = resetVersion;
			set({ pending: true });
			try {
				const response = await command(
					{
						type: "btw",
						question,
						...(recordId ? { recordId } : {}),
						...(images && images.length > 0 ? { images } : {}),
					},
					120_000,
				);
				if (!response.success) throw new Error(response.error);
				const record = (response.data as { record?: BtwHistoryRecord } | undefined)?.record;
				if (!record) throw new Error("Malformed /btw response");
				if (sessionVersion !== resetVersion) return record;
				const existing = get().records.find(candidate => candidate.id === record.id);
				const next = existing ? mergeRecord(existing, record) : record;
				set(state => ({
					records: upsertRecord(state.records, next),
					selectedId: next.id,
					branchableId: null,
					pending: false,
				}));
				return next;
			} catch (cause) {
				if (sessionVersion === resetVersion) set({ pending: false });
				throw cause;
			}
		},
		cancel: async recordId => {
			const sessionVersion = resetVersion;
			const response = await command({ type: "btw_cancel", recordId });
			if (!response.success) throw new Error(response.error);
			const data = (response.data ?? {}) as { cancelled?: boolean };
			// The sidecar already settled (or the id no longer matches): re-read the
			// history so a stale local `running` state cannot disable the composers.
			if (data.cancelled === false && sessionVersion === resetVersion) await get().refresh();
		},
		branch: async () => {
			const sessionVersion = resetVersion;
			const response = await command({ type: "btw_branch" });
			if (!response.success) throw new Error(response.error);
			const data = (response.data ?? {}) as { cancelled?: boolean };
			if (data.cancelled !== true && sessionVersion === resetVersion) set({ branchableId: null });
			return data;
		},
		inject: async recordId => {
			const response = await command({ type: "btw_inject", recordId });
			if (!response.success) throw new Error(response.error);
			return (response.data ?? { sent: false }) as { sent: boolean; reason?: string };
		},
		steer: async recordId => {
			const sessionVersion = resetVersion;
			const record = get().records.find(candidate => candidate.id === recordId);
			const latest = record ? getBtwLatestTurn(record) : null;
			const steerKey = record && latest ? `${record.id}:${latest.createdAt}` : null;
			const response = await command({ type: "btw_steer", recordId });
			if (!response.success) {
				if (/unknown command/i.test(response.error ?? "")) {
					return { sent: false, reason: translate("btw.steerUnsupported") };
				}
				throw new Error(response.error);
			}
			const data = (response.data ?? { sent: false }) as { sent: boolean; reason?: string };
			if (data.sent && steerKey && sessionVersion === resetVersion) {
				set(state => {
					const next = new Set(state.steeredKeys);
					next.add(steerKey);
					return { steeredKeys: next };
				});
			}
			return data;
		},
		dismissAside: asideId =>
			set(state => ({
				asides: state.asides.filter(item => item.id !== asideId),
			})),
		stageAside: aside =>
			set(state => {
				const index = state.asides.findIndex(item => item.id === aside.id);
				if (index === -1) return { asides: [...state.asides, aside] };
				const asides = state.asides.slice();
				asides[index] = aside;
				return { asides };
			}),
		unstageAside: asideId =>
			set(state => {
				const next = state.asides.filter(item => item.id !== asideId);
				return next.length === state.asides.length ? state : { asides: next };
			}),
		clearSettledAsides: () =>
			set(state => {
				const remaining = state.asides.filter(item => item.status === "running");
				return remaining.length === state.asides.length ? state : { asides: remaining };
			}),
		consumePendingRestores: () => {
			const current = get().pendingRestores;
			if (current.length === 0) return current;
			set({ pendingRestores: [] });
			return current;
		},
		applyFrame: frame => {
			if (frame.type === "btw_aside") {
				set(state => {
					const index = state.asides.findIndex(item => item.id === frame.aside.id);
					if (index !== -1) {
						const asides = state.asides.slice();
						asides[index] = frame.aside;
						return { asides };
					}
					// Replace the matching client-staged double-Enter card in place to avoid flicker.
					const stagedIndex = state.asides.findIndex(
						item => item.staged === true && item.question.trim() === frame.aside.question.trim(),
					);
					if (stagedIndex !== -1) {
						const asides = state.asides.slice();
						asides[stagedIndex] = frame.aside;
						return { asides };
					}
					return { asides: [...state.asides, frame.aside] };
				});
				return;
			}
			if (frame.type === "btw_aside_delta") {
				set(state => {
					const index = state.asides.findIndex(item => item.id === frame.asideId);
					if (index === -1) return state;
					const existing = state.asides[index]!;
					if (existing.status !== "running") return state;
					const asides = state.asides.slice();
					asides[index] = { ...existing, answer: existing.answer + frame.delta };
					return { asides };
				});
				return;
			}
			if (frame.type === "btw_aside_restore") {
				if (frame.messages.length === 0) return;
				set(state => ({ pendingRestores: [...state.pendingRestores, ...frame.messages] }));
				return;
			}
			if (frame.type === "btw_delta") {
				set(state => {
					const index = state.records.findIndex(record => record.id === frame.recordId);
					if (index === -1) return state;
					const record = state.records[index]!;
					const latest = getBtwLatestTurn(record);
					if (latest.status !== "running") return state;
					const patched = patchLatestTurn(record, {
						answer: latest.answer + frame.delta,
						updatedAt: Date.now(),
					});
					const records = state.records.slice();
					records[index] = patched;
					return { records };
				});
				return;
			}
			const record = frame.record;
			const latest = getBtwLatestTurn(record);
			set(state => {
				const isAsideRecord = frame.branchable === false || state.asides.some(item => item.recordId === record.id);
				const branchableId = isAsideRecord
					? state.branchableId === record.id
						? null
						: state.branchableId
					: latest.status === "complete"
						? record.id
						: latest.status === "running" || state.branchableId === record.id
							? null
							: state.branchableId;
				let asides = state.asides;
				if (record.inject) {
					const targetIndex = state.asides.findLastIndex(item => item.recordId === record.id);
					if (targetIndex !== -1) {
						const existing = state.asides[targetIndex]!;
						const mappedDelivery =
							record.inject === "sending"
								? "sending"
								: record.inject === "sent"
									? "sent"
									: existing.delivery === "sending"
										? "failed"
										: existing.delivery;
						if (mappedDelivery && mappedDelivery !== existing.delivery) {
							asides = state.asides.slice();
							asides[targetIndex] = { ...existing, delivery: mappedDelivery };
						}
					}
				}
				return {
					records: upsertRecord(state.records, record),
					branchableId,
					asides,
				};
			});
		},
		reset: () => {
			refreshVersion += 1;
			resetVersion += 1;
			set({ ...INITIAL, steeredKeys: new Set(), asides: [], pendingRestores: [] });
		},
	}));
}

const defaultBtwStore = createBtwStore();
export const useBtwStore = createScopedStoreHook("btw", defaultBtwStore);
