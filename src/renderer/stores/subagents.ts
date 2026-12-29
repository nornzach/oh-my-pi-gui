import { createStore } from "zustand/vanilla";
import type {
	AgentProgress,
	CompactionBoundaries,
	SubagentFrame,
	SubagentSnapshot,
	SubagentSubscriptionLevel,
} from "../../shared/rpc-types";
import { describeError } from "../lib/errors";
import { activeTabCommand, createScopedStoreHook, type TabCommand } from "./session-runtime-context";

/**
 * Subagent frames every tab subscribes to. `progress` carries lifecycle and
 * coalesced progress — all the dock, hub and DAG render; transcripts page in
 * through `get_subagent_messages`. `events` would add every subagent session
 * event, a full-message snapshot per streamed token, flooding the stdout pipe
 * that command responses share (gui#19).
 */
export const SUBAGENT_SUBSCRIPTION_LEVEL: SubagentSubscriptionLevel = "progress";

export type SubagentNode = SubagentSnapshot;

export interface SubagentsStore {
	subagents: Map<string, SubagentNode>;
	/** Why the roster could not be read. Rows stay on screen when set; an empty
	    roster plus an error is "couldn't load", never "nothing spawned". */
	error: string | null;
	applyFrame: (frame: SubagentFrame) => void;
	setSnapshots: (snapshots: SubagentNode[]) => void;
	/**
	 * Pull the full roster over get_subagents and MERGE it. Unlike
	 * setSnapshots this keeps local terminal rows: the RPC registry deletes
	 * completed/failed agents on their terminal lifecycle frame (AgentRegistry
	 * retains only parked/aborted refs), so a wholesale replace would make
	 * finished agents vanish from the UI on every poll. Best-effort — a
	 * failed fetch leaves frame-driven state untouched.
	 */
	refresh: (options?: { expect?: () => boolean; force?: boolean }) => Promise<void>;
	reset: () => void;
}

/**
 * Live (non-terminal) wire statuses, mirror of statusMeta().live in
 * components/panels/subagent-graph (component layer — not importable here).
 * Rows absent from a refresh fetch are dropped when live (released) but kept
 * when terminal (the server forgets them; the user is still looking at them).
 */
const LIVE_STATUSES: Record<string, true> = {
	started: true,
	running: true,
	pending: true,
	idle: true,
	parked: true,
	// Stale registrations remain server-owned rows and must disappear after
	// hub cancel removes them; do not retain them as terminal history.
	stale: true,
};

function normalizeSnapshot(snapshot: SubagentNode): SubagentNode {
	return snapshot.status === "running" && snapshot.live === false ? { ...snapshot, status: "stale" } : snapshot;
}

/**
 * Merge one fetched row over the local one: the fetch wins EXCEPT it may never
 * blank a populated label/progress field. Server rows discovered late (bare
 * AgentRegistry refs) can lack task/assignment/description/progress/sessionFile
 * that a progress frame already delivered — replacing wholesale would blank
 * the card and lose durationMs mid-poll.
 */
function mergeFetchedSnapshot(fresh: SubagentNode, prev: SubagentNode): SubagentNode {
	return {
		...fresh,
		task: fresh.task ?? prev.task,
		assignment: fresh.assignment ?? prev.assignment,
		description: fresh.description ?? prev.description,
		progress: fresh.progress ?? prev.progress,
		sessionFile: fresh.sessionFile ?? prev.sessionFile,
		spawnedAt: fresh.spawnedAt ?? prev.spawnedAt,
		compactionBoundaries:
			fresh.compactionBoundaries !== undefined ? fresh.compactionBoundaries : prev.compactionBoundaries,
	};
}

function compactionBoundariesEqual(
	a: CompactionBoundaries | null | undefined,
	b: CompactionBoundaries | null | undefined,
): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.thresholdPercent === b.thresholdPercent && a.speculationPercent === b.speculationPercent;
}

function recentToolEqual(
	a: AgentProgress["recentTools"][number] | undefined,
	b: AgentProgress["recentTools"][number] | undefined,
): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return a.tool === b.tool && a.args === b.args && a.endMs === b.endMs;
}

function modelOverrideEqual(a: AgentProgress["modelOverride"], b: AgentProgress["modelOverride"]): boolean {
	if (a === b) return true;
	if (!Array.isArray(a) || !Array.isArray(b)) return false;
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

function extractedToolDataEqual(a: AgentProgress["extractedToolData"], b: AgentProgress["extractedToolData"]): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	for (const key of keysA) {
		if (!Object.hasOwn(b, key)) return false;
		const arrA = a[key];
		const arrB = b[key];
		if (arrA === arrB) continue;
		if (!Array.isArray(arrA) || !Array.isArray(arrB) || arrA.length !== arrB.length) return false;
		if (arrA.length > 0 && JSON.stringify(arrA) !== JSON.stringify(arrB)) return false;
	}
	return true;
}

function progressShallowEqual(a: AgentProgress | undefined, b: AgentProgress | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	const aTools = a.recentTools ?? [];
	const bTools = b.recentTools ?? [];
	const aOutput = a.recentOutput ?? [];
	const bOutput = b.recentOutput ?? [];
	return (
		a.index === b.index &&
		a.id === b.id &&
		a.agent === b.agent &&
		a.agentSource === b.agentSource &&
		a.status === b.status &&
		a.task === b.task &&
		a.assignment === b.assignment &&
		a.description === b.description &&
		a.lastIntent === b.lastIntent &&
		a.currentTool === b.currentTool &&
		a.currentToolArgs === b.currentToolArgs &&
		a.currentToolIntent === b.currentToolIntent &&
		a.currentToolStartMs === b.currentToolStartMs &&
		a.toolCount === b.toolCount &&
		a.requests === b.requests &&
		a.tokens === b.tokens &&
		a.contextTokens === b.contextTokens &&
		a.contextWindow === b.contextWindow &&
		a.cost === b.cost &&
		a.durationMs === b.durationMs &&
		modelOverrideEqual(a.modelOverride, b.modelOverride) &&
		a.modelRole === b.modelRole &&
		a.resolvedModel === b.resolvedModel &&
		a.resolvedModelIsFallback === b.resolvedModelIsFallback &&
		extractedToolDataEqual(a.extractedToolData, b.extractedToolData) &&
		aTools.length === bTools.length &&
		(aTools.length === 0 ||
			(recentToolEqual(aTools[0], bTools[0]) &&
				recentToolEqual(aTools[aTools.length - 1], bTools[bTools.length - 1]))) &&
		aOutput.length === bOutput.length &&
		(aOutput.length === 0 ||
			(aOutput[0] === bOutput[0] && aOutput[aOutput.length - 1] === bOutput[bOutput.length - 1])) &&
		a.retryState?.attempt === b.retryState?.attempt &&
		a.retryState?.errorMessage === b.retryState?.errorMessage &&
		a.retryFailure?.attempt === b.retryFailure?.attempt &&
		a.retryFailure?.errorMessage === b.retryFailure?.errorMessage
	);
}

function snapshotShallowEqual(a: SubagentNode, b: SubagentNode): boolean {
	if (a === b) return true;
	return (
		a.id === b.id &&
		a.index === b.index &&
		a.agent === b.agent &&
		a.agentSource === b.agentSource &&
		a.description === b.description &&
		a.status === b.status &&
		a.live === b.live &&
		a.task === b.task &&
		a.assignment === b.assignment &&
		a.sessionFile === b.sessionFile &&
		a.lastUpdate === b.lastUpdate &&
		a.spawnedAt === b.spawnedAt &&
		a.parentToolCallId === b.parentToolCallId &&
		a.parentSubagentId === b.parentSubagentId &&
		a.kind === b.kind &&
		compactionBoundariesEqual(a.compactionBoundaries, b.compactionBoundaries) &&
		progressShallowEqual(a.progress, b.progress)
	);
}

export const createSubagentsStore = (command: TabCommand = activeTabCommand) => {
	let refreshVersion = 0;
	let inFlightRefresh: Promise<void> | null = null;
	return createStore<SubagentsStore>()((set, get) => ({
		subagents: new Map(),
		error: null,
		applyFrame: frame => {
			// Copy-on-first-write: frames that match no known subagent leave the
			// map untouched and must not trigger a re-render.
			let subagents: Map<string, SubagentNode> | null = null;

			switch (frame.type) {
				case "subagent_lifecycle": {
					const p = frame.payload;
					subagents = new Map(get().subagents);
					const existing = subagents.get(p.id);
					subagents.set(p.id, {
						id: p.id,
						index: p.index,
						agent: p.agent,
						agentSource: p.agentSource,
						description: p.description ?? existing?.description,
						status: p.status === "started" ? "running" : p.status,
						task: existing?.task,
						assignment: existing?.assignment,
						sessionFile: p.sessionFile ?? existing?.sessionFile,
						lastUpdate: Date.now(),
						// The sidecar stamps rows it lists; a start seen live is stamped here.
						spawnedAt: existing?.spawnedAt ?? (p.status === "started" ? Date.now() : undefined),
						parentToolCallId: p.parentToolCallId ?? existing?.parentToolCallId,
						parentSubagentId: p.parentSubagentId ?? existing?.parentSubagentId,
						progress: existing?.progress,
						compactionBoundaries: existing?.compactionBoundaries,
						kind: existing?.kind ?? "sub",
					});
					break;
				}
				case "subagent_progress": {
					// Attribute by stable id, not the per-batch index. A progress
					// frame can be the first frame observed after a late subscription,
					// so materialize the row instead of silently dropping it.
					const progress = frame.payload.progress;
					if (!progress?.id) break;
					const existing = get().subagents.get(progress.id);
					subagents = new Map(get().subagents);
					subagents.set(progress.id, {
						id: progress.id,
						index: frame.payload.index,
						agent: frame.payload.agent,
						agentSource: frame.payload.agentSource,
						description: progress.description ?? existing?.description,
						status: progress.status,
						task: frame.payload.task,
						assignment: frame.payload.assignment ?? existing?.assignment,
						sessionFile: frame.payload.sessionFile ?? existing?.sessionFile,
						lastUpdate: Date.now(),
						spawnedAt: existing?.spawnedAt,
						parentToolCallId: frame.payload.parentToolCallId ?? existing?.parentToolCallId,
						parentSubagentId: frame.payload.parentSubagentId ?? existing?.parentSubagentId,
						kind: existing?.kind ?? "sub",
						progress,
						compactionBoundaries:
							frame.payload.compactionBoundaries !== undefined
								? frame.payload.compactionBoundaries
								: existing?.compactionBoundaries,
					});
					break;
				}
			}

			if (subagents) set({ subagents });
		},
		setSnapshots: snapshots => {
			refreshVersion++;
			inFlightRefresh = null;
			const subagents = new Map<string, SubagentNode>();
			for (const snap of snapshots) {
				const normalized = normalizeSnapshot(snap);
				subagents.set(normalized.id, normalized);
			}
			set({ subagents });
		},
		refresh: async options => {
			if (!options?.force && !options?.expect && inFlightRefresh !== null) {
				return inFlightRefresh;
			}
			const version = ++refreshVersion;
			if (options?.expect) {
				inFlightRefresh = null;
			}
			const before = get().subagents;
			const run = (async () => {
				try {
					const res = await command({ type: "get_subagents" });
					// Post-await guard: the poll may have been sent for a tab/session
					// that is no longer foreground — its snapshots must not merge into
					// the new session's store.
					if (version !== refreshVersion || (options?.expect && !options.expect())) return;
					if (!res.success) {
						set({ error: describeError(res.error) });
						return;
					}
					const data = res.data as { subagents?: SubagentNode[] } | undefined;
					if (!data?.subagents) {
						if (get().error !== null) set({ error: null });
						return;
					}
					const current = get().subagents;
					const fetched = new Map<string, SubagentNode>();
					for (const snap of data.subagents) {
						const normalized = normalizeSnapshot(snap);
						fetched.set(normalized.id, normalized);
					}
					// Known rows keep their place: the roster reads this map's order as
					// spawn order, and a poll must not reshuffle it. New rows follow in
					// the server's order, which is spawn order too.
					let changed = false;
					const subagents = new Map<string, SubagentNode>();
					for (const [id, node] of current) {
						const fresh = fetched.get(id);
						if (fresh) {
							if (node !== before.get(id)) {
								subagents.set(id, node);
							} else {
								const merged = mergeFetchedSnapshot(fresh, node);
								if (snapshotShallowEqual(node, merged)) {
									subagents.set(id, node);
								} else {
									subagents.set(id, merged);
									changed = true;
								}
							}
						} else if (!LIVE_STATUSES[node.status] || node !== before.get(id)) {
							// Terminal rows the server has forgotten survive the merge — see the
							// refresh docstring (RPC registry deletes completed/failed agents).
							subagents.set(id, node);
						} else {
							changed = true;
						}
					}
					for (const [id, fresh] of fetched) {
						if (!subagents.has(id)) {
							subagents.set(id, fresh);
							changed = true;
						}
					}
					if (!changed && subagents.size === current.size) {
						if (get().error !== null) set({ error: null });
						return;
					}
					set({ subagents, error: null });
				} catch (cause) {
					// Best-effort poll: frames + hydration remain authoritative. The
					// failure is still recorded so the empty roster can name it.
					if (version !== refreshVersion || (options?.expect && !options.expect())) return;
					set({ error: describeError(cause) });
				}
			})();
			if (!options?.expect) {
				inFlightRefresh = run;
			}
			try {
				await run;
			} finally {
				if (inFlightRefresh === run) inFlightRefresh = null;
			}
		},
		reset: () => {
			refreshVersion++;
			inFlightRefresh = null;
			set({ subagents: new Map(), error: null });
		},
	}));
};

const defaultSubagentsStore = createSubagentsStore();
export const useSubagentsStore = createScopedStoreHook("subagents", defaultSubagentsStore);
