/**
 * PR Center store contracts (plan/21): probe gates the list on repo
 * availability, select loads detail and clears per-file state, toggleFile
 * lazy-loads diffs per path (expand → loading → ready, collapse removes),
 * checkout routes the result into a worktree-bound openTab.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RpcResponse } from "../../shared/rpc-types";
import { usePrCenterStore } from "./pr-center";
import { useTabsStore } from "./tabs";

function ok(data: unknown): RpcResponse {
	return { type: "response", command: "test", success: true, data };
}
function fail(error: string, code?: string): RpcResponse {
	return { type: "response", command: "test", success: false, error, code };
}

const REPO = { available: true, repo: "acme/widgets", defaultBranch: "main" };
const LIST_ITEM = {
	number: 42,
	title: "Add widget",
	url: "https://github.com/acme/widgets/pull/42",
	isDraft: false,
	authorLogin: "zach",
	headRefName: "feat/widget",
	baseRefName: "main",
	additions: 10,
	deletions: 2,
	updatedAt: "2026-08-01T00:00:00Z",
	reviewDecision: null,
	checks: { success: 2, failure: 0, pending: 0 },
};

function installMockOmp() {
	const omp = {
		rpc: {
			prRepo: vi.fn(async () => ok(REPO)),
			prList: vi.fn(async (_state?: string, _limit?: number) => ok([LIST_ITEM])),
			prGet: vi.fn(async (_number?: number) =>
				ok({
					number: 42,
					title: "Add widget",
					url: LIST_ITEM.url,
					isDraft: false,
					authorLogin: "zach",
					body: "body",
					baseRefName: "main",
					headRefName: "feat/widget",
					mergeStateStatus: "CLEAN",
					additions: 10,
					deletions: 2,
					reviewDecision: null,
					files: [{ path: "src/a.ts", changeType: "modified", additions: 10, deletions: 2 }],
					checks: [],
				}),
			),
			prDiff: vi.fn(async () => ok({ diff: "diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n" })),
			prCheckout: vi.fn(async () => ok({ path: "/wt/42-deadbeef", branch: "pr-42" })),
		},
		tabs: {
			list: vi.fn(async () => []),
			spawn: vi.fn(async () => ({ tabId: "t9" })),
			close: vi.fn(async () => true),
			setActive: vi.fn(async () => true),
		},
		events: { onTabStatus: vi.fn(() => () => {}) },
	};
	(globalThis as Record<string, unknown>).window = { omp } as unknown as Window;
	return omp;
}

beforeEach(() => {
	installMockOmp();
	usePrCenterStore.getState().reset();
	useTabsStore.setState({ tabs: [], activeTabId: null, bundles: new Map() });
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("pr-center store", () => {
	it("probe stores the repo and loads the list when available", async () => {
		await usePrCenterStore.getState().probe();
		expect(usePrCenterStore.getState().repo).toEqual(REPO);
		expect(usePrCenterStore.getState().list).toHaveLength(1);
	});

	it("probe does not list when the repo is unavailable", async () => {
		const omp = installMockOmp();
		omp.rpc.prRepo.mockResolvedValue(ok({ available: false, reason: "no_github_remote" }));
		await usePrCenterStore.getState().probe();
		const state = usePrCenterStore.getState();
		expect(state.list).toHaveLength(0);
		expect(omp.rpc.prList).not.toHaveBeenCalled();
	});

	it("select loads detail; toggleFile lazy-loads then removes the diff", async () => {
		await usePrCenterStore.getState().probe();
		await usePrCenterStore.getState().select(42);
		expect(usePrCenterStore.getState().detail?.number).toBe(42);

		await usePrCenterStore.getState().toggleFile("src/a.ts");
		const ready = usePrCenterStore.getState().expandedFiles["src/a.ts"];
		expect(ready && "diff" in ready && ready.diff).toContain("diff --git");

		await usePrCenterStore.getState().toggleFile("src/a.ts");
		expect(usePrCenterStore.getState().expandedFiles["src/a.ts"]).toBeUndefined();
	});

	it("select clears a previous selection's expanded files", async () => {
		await usePrCenterStore.getState().probe();
		await usePrCenterStore.getState().select(42);
		await usePrCenterStore.getState().toggleFile("src/a.ts");
		await usePrCenterStore.getState().select(42);
		expect(Object.keys(usePrCenterStore.getState().expandedFiles)).toHaveLength(0);
	});

	it("checkout opens a worktree-bound tab with the local workspace baseCwd (not GitHub slug)", async () => {
		const spawn = installMockOmp().tabs.spawn;
		useTabsStore.setState({
			tabs: [{ id: "tab-repo", cwd: "/repo/widgets", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-repo",
		});
		await usePrCenterStore.getState().probe();
		await usePrCenterStore.getState().checkout(42);
		expect(spawn).toHaveBeenCalledWith({
			cwd: "/wt/42-deadbeef",
			sessionPath: undefined,
			kind: "agent",
			worktree: { name: "pr-42", branch: "pr-42", baseCwd: "/repo/widgets" },
		});
	});

	it("probe clears previous repo selection, detail, and expanded diffs when switching repositories", async () => {
		const omp = installMockOmp();
		await usePrCenterStore.getState().probe();
		await usePrCenterStore.getState().select(42);
		await usePrCenterStore.getState().toggleFile("src/a.ts");
		expect(usePrCenterStore.getState().detail?.number).toBe(42);
		expect(Object.keys(usePrCenterStore.getState().expandedFiles)).toHaveLength(1);

		// Switch to Repo B (also available): must clear Repo A's selected PR and detail!
		omp.rpc.prRepo.mockResolvedValue(ok({ available: true, repo: "other/repo", defaultBranch: "main" }));
		omp.rpc.prList.mockResolvedValue(ok([{ ...LIST_ITEM, number: 7, title: "Repo B PR" }]));
		await usePrCenterStore.getState().probe();
		const state = usePrCenterStore.getState();
		expect(state.repo?.available && state.repo.repo).toBe("other/repo");
		expect(state.selected).toBeNull();
		expect(state.detail).toBeNull();
		expect(Object.keys(state.expandedFiles)).toHaveLength(0);
	});

	it("checkout failure toasts instead of spawning", async () => {
		const omp = installMockOmp();
		omp.rpc.prCheckout.mockResolvedValue(fail("boom", "pr_checkout_failed"));
		await usePrCenterStore.getState().probe();
		await usePrCenterStore.getState().checkout(42);
		expect(omp.tabs.spawn).not.toHaveBeenCalled();
	});

	it("setListState while loading issues a fresh list request and ignores the stale response", async () => {
		const omp = installMockOmp();
		const openReq = Promise.withResolvers<RpcResponse>();
		const mergedItem = { ...LIST_ITEM, number: 99, title: "Merged PR" };
		omp.rpc.prList.mockImplementation(async (state?: string) => {
			if (state === "open") return openReq.promise;
			return ok([mergedItem]);
		});

		const firstRefresh = usePrCenterStore.getState().refresh();
		expect(usePrCenterStore.getState().listLoading).toBe(true);

		// Switch to "merged" while "open" is still in flight.
		usePrCenterStore.getState().setListState("merged");
		await Promise.resolve();
		await Promise.resolve();
		expect(usePrCenterStore.getState().list.map(i => i.number)).toEqual([99]);

		// Stale "open" response resolves afterwards and must NOT overwrite the merged list.
		openReq.resolve(ok([LIST_ITEM]));
		await firstRefresh;
		expect(usePrCenterStore.getState().list.map(i => i.number)).toEqual([99]);
		expect(usePrCenterStore.getState().listState).toBe("merged");
	});

	it("select and toggleFile drop stale responses after switching PRs or collapsing", async () => {
		const omp = installMockOmp();
		const slowDetail = Promise.withResolvers<RpcResponse>();
		const slowDiff = Promise.withResolvers<RpcResponse>();
		omp.rpc.prGet.mockImplementation(async (num?: number) => {
			if (num === 10) return slowDetail.promise;
			return ok({
				number: 20,
				title: "PR 20",
				url: "https://github.com/acme/widgets/pull/20",
				isDraft: false,
				authorLogin: "zach",
				body: "",
				baseRefName: "main",
				headRefName: "feat/20",
				mergeStateStatus: "CLEAN",
				additions: 1,
				deletions: 0,
				reviewDecision: null,
				files: [{ path: "src/a.ts", changeType: "modified", additions: 1, deletions: 0 }],
				checks: [],
			});
		});
		omp.rpc.prDiff.mockImplementation(async () => slowDiff.promise);

		const select10 = usePrCenterStore.getState().select(10);
		await usePrCenterStore.getState().select(20);
		slowDetail.resolve(ok({ number: 10, title: "PR 10", files: [], checks: [] }));
		await select10;
		expect(usePrCenterStore.getState().selected).toBe(20);
		expect(usePrCenterStore.getState().detail?.number).toBe(20);

		// Expand then collapse while prDiff is still pending; stale diff must not re-expand.
		const expandPromise = usePrCenterStore.getState().toggleFile("src/a.ts");
		expect(usePrCenterStore.getState().expandedFiles["src/a.ts"]?.phase).toBe("loading");
		await usePrCenterStore.getState().toggleFile("src/a.ts");
		expect(usePrCenterStore.getState().expandedFiles["src/a.ts"]).toBeUndefined();
		slowDiff.resolve(ok({ diff: "stale diff" }));
		await expandPromise;
		expect(usePrCenterStore.getState().expandedFiles["src/a.ts"]).toBeUndefined();
	});

	it("checkout guards against concurrent double-clicks", async () => {
		const omp = installMockOmp();
		const pendingCheckout = Promise.withResolvers<RpcResponse>();
		omp.rpc.prCheckout.mockImplementation(() => pendingCheckout.promise);

		const first = usePrCenterStore.getState().checkout(42);
		expect(usePrCenterStore.getState().checkingOut).toBe(42);
		const second = usePrCenterStore.getState().checkout(42);
		expect(omp.rpc.prCheckout).toHaveBeenCalledTimes(1);

		pendingCheckout.resolve(ok({ path: "/wt/42", branch: "pr-42" }));
		await Promise.all([first, second]);
		expect(usePrCenterStore.getState().checkingOut).toBeNull();
	});

	it("probe clears stale list and detail when repo becomes unavailable", async () => {
		const omp = installMockOmp();
		await usePrCenterStore.getState().probe();
		await usePrCenterStore.getState().select(42);
		expect(usePrCenterStore.getState().list).toHaveLength(1);
		expect(usePrCenterStore.getState().detail?.number).toBe(42);

		omp.rpc.prRepo.mockResolvedValue(ok({ available: false, reason: "no_github_remote" }));
		await usePrCenterStore.getState().probe();
		expect(usePrCenterStore.getState().list).toEqual([]);
		expect(usePrCenterStore.getState().selected).toBeNull();
		expect(usePrCenterStore.getState().detail).toBeNull();
	});
});
