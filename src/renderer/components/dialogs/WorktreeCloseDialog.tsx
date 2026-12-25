/**
 * Worktree-tab close prompt (plan/20): runs when a worktree-bound tab is
 * closed, BEFORE closeTab. Queries the tab's OWN sidecar via commandForTab
 * (background tabs stay untouched — no forced switch), then:
 * - clean → [删除并关闭] / [保留并关闭] / [取消]
 * - dirty → counts + [强制删除（丢弃改动）] / [保留并关闭] / [取消]
 * The remove RPC also rides the tab's sidecar; the tab closes right after,
 * so the sidecar's cwd-inside-removed-dir never matters.
 */

import { useEffect, useRef, useState } from "react";
import type { RpcGitStatus } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { replaceWithBlankTab } from "../../lib/tab-close";
import { useSessionFolders } from "../../stores/session-folders";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Modal, Spinner } from "../common";

type QueryState = { phase: "loading" } | { phase: "ready"; status: RpcGitStatus | null } | { phase: "error" };

export function WorktreeCloseDialog() {
	const t = useT();
	const prompt = useUiStore(state => state.worktreeClosePrompt);
	const closePrompt = useUiStore(state => state.closeWorktreeClosePrompt);
	const tab = useTabsStore(state => state.tabs.find(entry => entry.id === prompt?.tabId));
	const closeTab = useTabsStore(state => state.closeTab);

	const [query, setQuery] = useState<QueryState>({ phase: "loading" });
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const promptTabId = prompt?.tabId ?? null;
	const tabReady = tab?.status === "ready";
	const hasWorktree = Boolean(tab?.worktree);

	useEffect(() => {
		if (promptTabId && !hasWorktree && !busyRef.current) {
			closePrompt();
		}
	}, [closePrompt, hasWorktree, promptTabId]);

	useEffect(() => {
		if (!promptTabId) return;
		setQuery({ phase: "loading" });
		busyRef.current = false;
		setBusy(false);
		if (!tabReady) {
			setQuery({ phase: "error" });
			return;
		}
		let cancelled = false;
		window.omp.rpc
			.commandForTab(promptTabId, { type: "get_git_status" })
			.then(response => {
				if (cancelled) return;
				setQuery(response.success ? { phase: "ready", status: response.data as RpcGitStatus } : { phase: "error" });
			})
			.catch(() => {
				if (!cancelled) setQuery({ phase: "error" });
			});
		return () => {
			cancelled = true;
		};
	}, [promptTabId, tabReady]);

	if (!prompt || !tab?.worktree) return null;
	const worktree = tab.worktree;
	const sidecarReady = tab.status === "ready";
	const status = query.phase === "ready" ? query.status : null;
	const dirty = status !== null && (status.staged > 0 || status.unstaged > 0 || status.untracked > 0);

	const finish = (targetTabId = prompt.tabId) => {
		if (useUiStore.getState().worktreeClosePrompt?.tabId === targetTabId) closePrompt();
		const tabsState = useTabsStore.getState();
		const liveTab = tabsState.tabs.find(entry => entry.id === targetTabId);
		if (!liveTab) return;
		if (tabsState.tabs.length <= 1 && useSessionFolders.getState().folders.length === 0) {
			void replaceWithBlankTab(liveTab).catch(cause => {
				toast({ variant: "error", title: t("worktreeClose.removeFailed"), message: describeError(cause) });
			});
			return;
		}
		void closeTab(targetTabId).catch(cause => {
			toast({ variant: "error", title: t("worktreeClose.removeFailed"), message: describeError(cause) });
		});
	};

	const removeAndClose = async (force: boolean) => {
		if (!sidecarReady || busyRef.current || busy) return;
		const targetTabId = prompt.tabId;
		const targetCwd = tab.cwd;
		busyRef.current = true;
		setBusy(true);
		try {
			const response = await window.omp.rpc.commandForTab(
				targetTabId,
				{ type: "worktree_remove", path: targetCwd, force },
				60_000,
			);
			if (!response.success) {
				toast({ variant: "error", title: t("worktreeClose.removeFailed"), message: response.error });
				return;
			}
			finish(targetTabId);
		} catch (error) {
			toast({ variant: "error", title: t("worktreeClose.removeFailed"), message: describeError(error) });
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	};

	return (
		<Modal
			open
			onClose={() => {
				if (!busy) closePrompt();
			}}
			title={t("worktreeClose.title", { name: worktree.name })}
			size="sm"
		>
			{query.phase === "loading" ? (
				<div className="flex items-center justify-center gap-2 py-6 text-omp-xs text-(--omp-dim)">
					<Spinner size="sm" />
					<span>{t("worktreeClose.checking")}</span>
				</div>
			) : (
				<div className="flex flex-col gap-4">
					{query.phase === "error" ? (
						<p className="text-omp-lg leading-relaxed text-(--omp-muted)">
							{sidecarReady ? t("worktreeClose.statusUnknown") : t("worktreeClose.notConnected")}
						</p>
					) : dirty && status ? (
						<p className="text-omp-lg leading-relaxed text-(--omp-warning)">
							{t("worktreeClose.dirtyBody", {
								staged: String(status.staged),
								unstaged: String(status.unstaged),
								untracked: String(status.untracked),
							})}
						</p>
					) : (
						<p className="text-omp-lg leading-relaxed text-(--omp-muted)">{t("worktreeClose.cleanBody")}</p>
					)}
					<p className="truncate font-mono text-omp-sm text-(--omp-dim)" title={tab.cwd}>
						{worktree.branch} — {tab.cwd}
					</p>
					<div className="flex flex-col gap-2">
						{query.phase === "ready" && (
							<Button
								variant={dirty ? "danger" : "primary"}
								disabled={!sidecarReady || busy}
								loading={busy}
								onClick={() => void removeAndClose(dirty)}
							>
								{dirty ? t("worktreeClose.forceDelete") : t("worktreeClose.delete")}
							</Button>
						)}
						<Button variant="ghost" onClick={() => finish()} disabled={busy}>
							{t("worktreeClose.keep")}
						</Button>
						<Button variant="ghost" onClick={closePrompt} disabled={busy}>
							{t("common.cancel")}
						</Button>
					</div>
				</div>
			)}
		</Modal>
	);
}
