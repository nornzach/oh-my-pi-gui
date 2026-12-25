import { create } from "zustand";
import type { RpcPrDetail, RpcPrListItem, RpcPrRepo } from "../../shared/rpc-types";
import { describeError } from "../lib/errors";
import { translate } from "../lib/i18n";
import { useSessionStore } from "./session";
import { useTabsStore } from "./tabs";
import { toast } from "./toast";

/**
 * PR Center store (plan/21): repo probe → list → detail → per-file lazy
 * diffs, plus the create/checkout actions. One store per window (the panel
 * is a singleton); everything re-probes on repo/cwd change at open time.
 */
interface PrCenterStore {
	repo: RpcPrRepo | null;
	listState: "open" | "closed" | "merged" | "all";
	list: RpcPrListItem[];
	listLoading: boolean;
	selected: number | null;
	detail: RpcPrDetail | null;
	detailLoading: boolean;
	/** PR number currently being checked out into a worktree tab, if any. */
	checkingOut: number | null;
	/** Expanded file paths and their diff state. */
	expandedFiles: Record<string, { phase: "loading" } | { phase: "ready"; diff: string } | { phase: "error" }>;
	error: string | null;

	probe: () => Promise<void>;
	refresh: () => Promise<void>;
	setListState: (state: "open" | "closed" | "merged" | "all") => void;
	select: (number: number) => Promise<void>;
	refreshDetail: (number: number) => Promise<void>;
	toggleFile: (path: string) => Promise<void>;
	checkout: (number: number) => Promise<void>;
	reset: () => void;
}

const initialState = {
	repo: null,
	listState: "open" as const,
	list: [],
	listLoading: false,
	selected: null,
	detail: null,
	detailLoading: false,
	checkingOut: null,
	expandedFiles: {},
	error: null,
};

let probeRequestSeq = 0;
let listRequestSeq = 0;
let selectRequestSeq = 0;
let fileRequestSeq = 0;
const fileRequestTokens = new Map<string, number>();

export const usePrCenterStore = create<PrCenterStore>()((set, get) => ({
	...initialState,

	probe: async () => {
		const seq = ++probeRequestSeq;
		set({ error: null });
		try {
			const response = await window.omp.rpc.prRepo();
			if (seq !== probeRequestSeq) return;
			if (!response.success) {
				set({ repo: null, error: describeError(response.error) });
				return;
			}
			const repo = response.data as RpcPrRepo;
			if (!repo.available) {
				listRequestSeq++;
				selectRequestSeq++;
				fileRequestTokens.clear();
				set({
					repo,
					list: [],
					listLoading: false,
					selected: null,
					detail: null,
					detailLoading: false,
					expandedFiles: {},
				});
				return;
			}
			const prevRepo = get().repo;
			const repoChanged = !prevRepo?.available || prevRepo.repo !== repo.repo;
			if (repoChanged) {
				selectRequestSeq++;
				fileRequestTokens.clear();
				set({
					repo,
					list: [],
					selected: null,
					detail: null,
					detailLoading: false,
					expandedFiles: {},
				});
			} else {
				set({ repo });
			}
			await get().refresh();
		} catch (error) {
			if (seq !== probeRequestSeq) return;
			set({ repo: null, error: describeError(error) });
		}
	},

	refresh: async () => {
		const seq = ++listRequestSeq;
		const requestedState = get().listState;
		set({ listLoading: true, error: null });
		try {
			const response = await window.omp.rpc.prList(requestedState, 50);
			if (seq !== listRequestSeq) return;
			if (!response.success) {
				set({ error: describeError(response.error), listLoading: false });
				return;
			}
			set({ list: response.data as RpcPrListItem[], listLoading: false });
		} catch (error) {
			if (seq !== listRequestSeq) return;
			set({ error: describeError(error), listLoading: false });
		}
	},

	setListState: state => {
		if (state === get().listState) return;
		selectRequestSeq++;
		fileRequestTokens.clear();
		set({ listState: state, selected: null, detail: null, detailLoading: false, expandedFiles: {} });
		void get().refresh();
	},

	select: async number => {
		const seq = ++selectRequestSeq;
		fileRequestTokens.clear();
		set({ selected: number, detail: null, detailLoading: true, expandedFiles: {}, error: null });
		try {
			const response = await window.omp.rpc.prGet(number);
			if (seq !== selectRequestSeq || get().selected !== number) return;
			if (!response.success) {
				set({ error: describeError(response.error), detailLoading: false });
				return;
			}
			set({ detail: response.data as RpcPrDetail, detailLoading: false });
		} catch (error) {
			if (seq !== selectRequestSeq || get().selected !== number) return;
			set({ error: describeError(error), detailLoading: false });
		}
	},

	refreshDetail: async number => {
		if (get().selected !== number) return;
		const seq = ++selectRequestSeq;
		try {
			const response = await window.omp.rpc.prGet(number);
			if (seq !== selectRequestSeq || get().selected !== number) return;
			if (response.success) {
				set({ detail: response.data as RpcPrDetail, detailLoading: false });
			}
		} catch {
			// Preserve currently shown PR detail on transient silent refresh failure.
		}
	},

	toggleFile: async path => {
		const current = get().expandedFiles[path];
		if (current) {
			fileRequestTokens.delete(path);
			const next = { ...get().expandedFiles };
			delete next[path];
			set({ expandedFiles: next });
			return;
		}
		const number = get().selected;
		if (number === null) return;
		const token = ++fileRequestSeq;
		fileRequestTokens.set(path, token);
		set(state => ({ expandedFiles: { ...state.expandedFiles, [path]: { phase: "loading" } } }));
		try {
			const response = await window.omp.rpc.prDiff(number, path);
			if (get().selected !== number || fileRequestTokens.get(path) !== token) return;
			set(state => {
				// pr_diff success arm carries { diff: string } (rpc-types.ts) — named
				// const instead of inline-cast-access so the assertion has one home.
				const data = response.data as { diff: string } | undefined;
				return {
					expandedFiles: {
						...state.expandedFiles,
						[path]: response.success && data ? { phase: "ready", diff: data.diff } : { phase: "error" },
					},
				};
			});
		} catch {
			if (get().selected !== number || fileRequestTokens.get(path) !== token) return;
			set(state => ({ expandedFiles: { ...state.expandedFiles, [path]: { phase: "error" } } }));
		}
	},

	checkout: async number => {
		if (get().checkingOut !== null) return;
		set({ checkingOut: number });
		try {
			const response = await window.omp.rpc.prCheckout(number);
			if (!response.success) {
				toast({ variant: "error", title: translate("prCenter.checkoutFailed"), message: response.error });
				return;
			}
			const result = response.data as { path: string; branch: string };
			const tabsState = useTabsStore.getState();
			const activeTab = tabsState.tabs.find(tab => tab.id === tabsState.activeTabId);
			const baseCwd = activeTab?.worktree?.baseCwd || activeTab?.cwd || useSessionStore.getState().cwd || "";
			const tabId = await useTabsStore.getState().openTab({
				cwd: result.path,
				worktree: {
					name: `pr-${number}`,
					branch: result.branch,
					baseCwd,
				},
			});
			if (tabId)
				toast({ variant: "success", message: translate("prCenter.checkoutOpened", { number: String(number) }) });
		} catch (error) {
			toast({ variant: "error", title: translate("prCenter.checkoutFailed"), message: String(error) });
		} finally {
			set(state => (state.checkingOut === number ? { checkingOut: null } : state));
		}
	},

	reset: () => {
		probeRequestSeq++;
		listRequestSeq++;
		selectRequestSeq++;
		fileRequestTokens.clear();
		set(initialState);
	},
}));
