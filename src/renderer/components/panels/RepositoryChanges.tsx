import {
	Archive,
	ArchiveRestore,
	ArrowDown,
	ArrowUp,
	Check,
	ChevronsDownUp,
	ChevronsUpDown,
	CircleCheck,
	FolderX,
	GitBranch,
	GitCommitHorizontal,
	Minus,
	Plus,
	RefreshCw,
	Sparkles,
	Undo2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IpcGitStatusDetailed } from "../../../shared/ipc-types";
import type { RpcGitChanges, RpcGitDiff } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import type { TabRpc } from "../../lib/tab-rpc";
import { useTabRpc } from "../../lib/tab-rpc";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { Button, ConfirmDialog } from "../common";
import { showPathMenu } from "../common/LinkMenu";
import {
	ChangeBadge,
	countDiffLines,
	DiffBody,
	DiffFileCard,
	DiffStat,
	FileLabel,
	gitChangeKind,
	PanelEmpty,
	PanelSearch,
	ToolbarIconButton,
} from "./workspace-ui";

/** Lists at most this long get their +/- counts fetched up front. */
const PREFETCH_LIMIT = 40;
const PREFETCH_CONCURRENCY = 4;
/** Small change sets open fully — reading them is the whole point. */
const AUTO_EXPAND_LIMIT = 3;
/** Past this many files the filter field earns its row. */
const SEARCH_THRESHOLD = 6;

type DiffState =
	| { state: "loading" }
	| { state: "ready"; diff: RpcGitDiff; adds: number; removes: number }
	| { state: "error"; error: string };

export function RepositoryChanges({ split = false }: { split?: boolean }) {
	const t = useT();
	const rpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const [refresh, setRefresh] = useState(0);
	const [changes, setChanges] = useState<RpcGitChanges | null>(null);
	const [gitStatus, setGitStatus] = useState<IpcGitStatusDetailed | null>(null);
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
	const [diffs, setDiffs] = useState<ReadonlyMap<string, DiffState>>(new Map());
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [query, setQuery] = useState("");
	const [commitMessage, setCommitMessage] = useState("");
	const [amend, setAmend] = useState(false);
	const [gitBusy, setGitBusy] = useState<string | null>(null);
	const gitBusyRef = useRef<string | null>(null);
	const [creatingBranch, setCreatingBranch] = useState(false);
	const [newBranchName, setNewBranchName] = useState("");
	const [pendingDiscard, setPendingDiscard] = useState<{ path: string; untracked: boolean } | null>(null);
	const loadedFor = useRef<TabRpc | null>(null);
	const rpcRef = useRef(rpc);
	rpcRef.current = rpc;
	const gitActionSeq = useRef(0);
	/** Bumped per successful list load; stale diff responses from an older list are dropped. */
	const generation = useRef(0);
	const requested = useRef(new Set<string>());

	const hasNativeGit = typeof window !== "undefined" && typeof window.omp?.git?.status === "function";

	// A run that just settled may have changed the checkout: re-read it, so an
	// open drawer follows the agent's work without a manual refresh.
	const isStreaming = useSessionStore(state => state.isStreaming);
	const wasStreaming = useRef(isStreaming);
	useEffect(() => {
		if (wasStreaming.current && !isStreaming) setRefresh(value => value + 1);
		wasStreaming.current = isStreaming;
	}, [isStreaming]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: refresh explicitly reloads the checkout.
	useEffect(() => {
		let active = true;
		setLoading(true);
		const switched = loadedFor.current !== rpc;
		if (switched) {
			gitActionSeq.current += 1;
			gitBusyRef.current = null;
			setGitBusy(null);
			setChanges(null);
			setGitStatus(null);
			setExpanded(new Set());
			setCommitMessage("");
			setAmend(false);
			setCreatingBranch(false);
			setNewBranchName("");
			setPendingDiscard(null);
		}
		setError(null);
		const statusPromise = hasNativeGit
			? window.omp.git.status(tabId ?? undefined).catch(() => null)
			: Promise.resolve(null);
		void Promise.all([Promise.resolve().then(() => rpc.getGitChanges()), statusPromise])
			.then(([response, detailed]) => {
				if (!active) return;
				if (!response.success) throw new Error(response.error ?? t("rpc.failed"));
				const next = response.data as RpcGitChanges;
				const first = loadedFor.current !== rpc;
				loadedFor.current = rpc;
				generation.current++;
				requested.current = new Set();
				setDiffs(new Map());
				setChanges(next);
				if (detailed) setGitStatus(detailed);
				const paths = new Set(next.files.map(file => file.path));
				setExpanded(previous =>
					first && next.files.length <= AUTO_EXPAND_LIMIT
						? paths
						: new Set([...previous].filter(path => paths.has(path))),
				);
			})
			.catch(cause => {
				if (active) setError(describeError(cause));
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, [rpc, refresh, t, hasNativeGit, tabId]);

	const runGitAction = useCallback(
		async (
			key: string,
			action: () => Promise<{ ok: boolean; output?: string; error?: string }>,
			successMsg?: string,
		) => {
			if (gitBusyRef.current) return;
			const originRpc = rpc;
			const seq = ++gitActionSeq.current;
			gitBusyRef.current = key;
			setGitBusy(key);
			try {
				const res = await action();
				if (!res.ok) {
					toast({ variant: "error", message: res.error ?? t("rpc.failed") });
					return;
				}
				if (successMsg) toast({ variant: "success", message: successMsg, durationMs: 2000 });
				if (rpcRef.current === originRpc) setRefresh(value => value + 1);
			} catch (cause) {
				toast({ variant: "error", message: describeError(cause) });
			} finally {
				if (gitActionSeq.current === seq) {
					gitBusyRef.current = null;
					setGitBusy(null);
				}
			}
		},
		[rpc, t],
	);

	const loadDiff = useCallback(
		async (path: string) => {
			if (requested.current.has(path)) return;
			requested.current.add(path);
			const owner = generation.current;
			setDiffs(previous => new Map(previous).set(path, { state: "loading" }));
			try {
				const response = await rpc.getGitDiff(path);
				if (!response.success) throw new Error(response.error ?? t("rpc.failed"));
				const diff = response.data as RpcGitDiff;
				const counts = diff.kind === "text" ? countDiffLines(diff.diff) : { adds: 0, removes: 0 };
				if (owner !== generation.current) return;
				setDiffs(previous => new Map(previous).set(path, { state: "ready", diff, ...counts }));
			} catch (cause) {
				if (owner !== generation.current) return;
				setDiffs(previous => new Map(previous).set(path, { state: "error", error: describeError(cause) }));
			}
		},
		[rpc, t],
	);

	// Expanded cards need their body; short lists also get counts up front.
	useEffect(() => {
		if (!changes?.isRepo) return;
		const wanted = [...expanded];
		if (changes.files.length <= PREFETCH_LIMIT) wanted.push(...changes.files.map(file => file.path));
		const queue = [...new Set(wanted)].filter(path => !requested.current.has(path));
		if (queue.length === 0) return;
		let cancelled = false;
		const worker = async () => {
			while (!cancelled) {
				const path = queue.shift();
				if (!path) return;
				await loadDiff(path);
			}
		};
		for (let i = 0; i < PREFETCH_CONCURRENCY; i++) void worker();
		return () => {
			cancelled = true;
		};
	}, [changes, expanded, loadDiff]);

	const files = useMemo(() => {
		const needle = query.trim().toLocaleLowerCase();
		return changes?.files.filter(file => file.path.toLocaleLowerCase().includes(needle)) ?? [];
	}, [changes, query]);

	const stagedMap = useMemo(() => new Map((gitStatus?.staged ?? []).map(item => [item.path, item])), [gitStatus]);
	const unstagedMap = useMemo(() => new Map((gitStatus?.unstaged ?? []).map(item => [item.path, item])), [gitStatus]);

	const totals = useMemo(() => {
		let adds = 0;
		let removes = 0;
		let counted = 0;
		for (const entry of diffs.values()) {
			if (entry.state !== "ready") continue;
			adds += entry.adds;
			removes += entry.removes;
			counted++;
		}
		return counted > 0 ? { adds, removes } : null;
	}, [diffs]);

	const toggle = (path: string) =>
		setExpanded(previous => {
			const next = new Set(previous);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
	const allExpanded = files.length > 0 && files.every(file => expanded.has(file.path));
	const root = changes?.root?.replace(/[\\/]+$/, "");
	const fileCount = changes?.files.length ?? 0;
	const hasGitChanges = fileCount > 0 || (gitStatus?.staged.length ?? 0) > 0 || (gitStatus?.unstaged.length ?? 0) > 0;

	const refreshButton = (
		<ToolbarIconButton label={t("common.refresh")} disabled={loading} onClick={() => setRefresh(value => value + 1)}>
			<RefreshCw size={14} className={cx(loading && changes && "animate-spin")} />
		</ToolbarIconButton>
	);

	const handleCommit = async () => {
		if (!hasNativeGit) return;
		if (!commitMessage.trim() && !amend) {
			toast({ variant: "warning", message: t("gitOps.commitMessageRequired") });
			return;
		}
		const originRpc = rpc;
		await runGitAction(
			"commit",
			async () => {
				if (!amend && (gitStatus?.staged.length ?? 0) === 0 && hasGitChanges) {
					const stagedRes = await window.omp.git.stage(undefined, tabId ?? undefined);
					if (!stagedRes.ok) return stagedRes;
				}
				const res = await window.omp.git.commit(commitMessage, amend, tabId ?? undefined);
				if (res.ok && rpcRef.current === originRpc) {
					setCommitMessage("");
					setAmend(false);
				}
				return res;
			},
			t("gitOps.committed"),
		);
	};

	const handleCreateBranch = async () => {
		const name = newBranchName.trim();
		if (!name || !hasNativeGit) return;
		const originRpc = rpc;
		await runGitAction(
			"create-branch",
			async () => {
				const res = await window.omp.git.checkout(name, true, tabId ?? undefined);
				if (res.ok && rpcRef.current === originRpc) {
					setCreatingBranch(false);
					setNewBranchName("");
				}
				return res;
			},
			t("gitOps.branchSwitched", { branch: name }),
		);
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<p className="sr-only">{t("diffPanel.repositoryScope")}</p>
			<div className="flex h-9 shrink-0 items-center gap-2 pr-2 pl-3" title={t("diffPanel.repositoryScope")}>
				<span className="min-w-0 flex-1 truncate text-omp-sm text-(--omp-muted)">
					{changes?.isRepo && fileCount > 0
						? t("diffPanel.filesChanged", { count: fileCount, plural: fileCount === 1 ? "" : "s" })
						: t("diffPanel.mode.repository")}
				</span>
				{totals && <DiffStat adds={totals.adds} removes={totals.removes} />}
				{fileCount > 1 && (
					<ToolbarIconButton
						label={t(allExpanded ? "diffPanel.collapseAll" : "diffPanel.expandAll")}
						onClick={() => setExpanded(allExpanded ? new Set() : new Set(files.map(file => file.path)))}
					>
						{allExpanded ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
					</ToolbarIconButton>
				)}
				{refreshButton}
			</div>

			{/* Native Git bar: branch switcher, sync, stash, and commit composer */}
			{hasNativeGit && changes?.isRepo && gitStatus?.isRepo && (
				<div className="shrink-0 space-y-2 border-b border-(--omp-border-muted) px-3 pb-2.5">
					<div className="flex flex-wrap items-center gap-1.5">
						<GitBranch size={12} className="shrink-0 text-(--omp-accent)" />
						<select
							aria-label={t("gitOps.branch")}
							disabled={gitBusy !== null}
							value={gitStatus.branch}
							onChange={event => {
								const nextBranch = event.target.value;
								if (!nextBranch || nextBranch === gitStatus.branch) return;
								void runGitAction(
									"checkout",
									() => window.omp.git.checkout(nextBranch, false, tabId ?? undefined),
									t("gitOps.branchSwitched", { branch: nextBranch }),
								);
							}}
							className="h-6 max-w-[160px] truncate rounded border border-(--omp-input-border) bg-(--omp-input-bg) px-1.5 font-mono text-omp-xs text-(--omp-text) focus:border-(--omp-input-focus-border) focus:outline-none"
						>
							{!gitStatus.branches.filter(b => !b.startsWith("(")).includes(gitStatus.branch) &&
								gitStatus.branch && (
									<option
										disabled={gitStatus.branch.startsWith("(") || gitStatus.branch.includes(" (no branch)")}
										value={gitStatus.branch}
									>
										{gitStatus.branch}
									</option>
								)}
							{gitStatus.branches
								.filter(branch => !branch.startsWith("("))
								.map(branch => (
									<option key={branch} value={branch}>
										{branch}
									</option>
								))}
						</select>
						<ToolbarIconButton
							label={t("gitOps.newBranch")}
							disabled={gitBusy !== null}
							onClick={() => setCreatingBranch(open => !open)}
						>
							<Plus size={12} />
						</ToolbarIconButton>
						<div className="ml-auto flex items-center gap-1">
							<ToolbarIconButton
								label={t("gitOps.pull")}
								disabled={gitBusy !== null}
								onClick={() =>
									void runGitAction(
										"pull",
										() => window.omp.git.sync("pull", tabId ?? undefined),
										t("gitOps.pulled"),
									)
								}
							>
								<span className="flex items-center gap-0.5 text-omp-xxs">
									<ArrowDown size={11} />
									{gitStatus.behind > 0 ? gitStatus.behind : null}
								</span>
							</ToolbarIconButton>
							<ToolbarIconButton
								label={t("gitOps.push")}
								disabled={gitBusy !== null}
								onClick={() =>
									void runGitAction(
										"push",
										() => window.omp.git.sync("push", tabId ?? undefined),
										t("gitOps.pushed"),
									)
								}
							>
								<span className="flex items-center gap-0.5 text-omp-xxs">
									<ArrowUp size={11} />
									{gitStatus.ahead > 0 ? gitStatus.ahead : null}
								</span>
							</ToolbarIconButton>
							<ToolbarIconButton
								label={t("gitOps.stashPush")}
								disabled={gitBusy !== null || !hasGitChanges}
								onClick={() =>
									void runGitAction(
										"stash-push",
										() => window.omp.git.stash("push", undefined, tabId ?? undefined),
										t("gitOps.stashed"),
									)
								}
							>
								<Archive size={12} />
							</ToolbarIconButton>
							{gitStatus.stashes.length > 0 && (
								<ToolbarIconButton
									label={t("gitOps.stashPop", { count: gitStatus.stashes.length })}
									disabled={gitBusy !== null}
									onClick={() =>
										void runGitAction(
											"stash-pop",
											() => window.omp.git.stash("pop", undefined, tabId ?? undefined),
											t("gitOps.stashPopped"),
										)
									}
								>
									<ArchiveRestore size={12} />
								</ToolbarIconButton>
							)}
						</div>
					</div>
					{creatingBranch && (
						<form
							className="flex items-center gap-1.5"
							onSubmit={event => {
								event.preventDefault();
								void handleCreateBranch();
							}}
						>
							<input
								type="text"
								autoFocus
								disabled={gitBusy !== null}
								value={newBranchName}
								onChange={event => setNewBranchName(event.target.value)}
								onKeyDown={event => {
									if (isImeKeyEvent(event)) {
										if (event.key === "Enter") event.preventDefault();
										return;
									}
									if (event.key === "Escape") {
										event.preventDefault();
										event.stopPropagation();
										setCreatingBranch(false);
									}
								}}
								placeholder={t("gitOps.newBranchPlaceholder")}
								className="h-6 min-w-0 flex-1 rounded border border-(--omp-input-border) bg-(--omp-input-bg) px-2 font-mono text-omp-xs text-(--omp-text) outline-none focus:border-(--omp-input-focus-border)"
							/>
							<Button
								size="sm"
								variant="primary"
								disabled={gitBusy !== null || !newBranchName.trim()}
								loading={gitBusy === "create-branch"}
								type="submit"
							>
								{t("gitOps.create")}
							</Button>
						</form>
					)}
					{(hasGitChanges || amend) && (
						<div className="space-y-1.5">
							<div className="flex items-center gap-1.5">
								<input
									type="text"
									value={commitMessage}
									disabled={gitBusy !== null}
									onChange={event => setCommitMessage(event.target.value)}
									onKeyDown={event => {
										if (isImeKeyEvent(event)) {
											if (event.key === "Enter") event.preventDefault();
											return;
										}
										if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
											event.preventDefault();
											void handleCommit();
										}
									}}
									placeholder={t("gitOps.commitPlaceholder")}
									className="h-7 min-w-0 flex-1 rounded border border-(--omp-input-border) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) outline-none focus:border-(--omp-input-focus-border)"
								/>
								<ToolbarIconButton
									label={t("gitOps.aiCommit")}
									onClick={() => {
										window.dispatchEvent(
											new CustomEvent("omp:fill-composer", {
												detail: { text: "/commit ", prepend: true, tabId: tabId ?? undefined },
											}),
										);
									}}
								>
									<Sparkles size={12} />
								</ToolbarIconButton>
							</div>
							<div className="flex flex-wrap items-center gap-2 text-omp-xxs">
								<label className="flex cursor-pointer items-center gap-1 text-(--omp-muted)">
									<input
										type="checkbox"
										checked={amend}
										onChange={event => setAmend(event.target.checked)}
										className="h-3 w-3 accent-(--omp-accent)"
									/>
									<span>{t("gitOps.amend")}</span>
								</label>
								<button
									type="button"
									disabled={gitBusy !== null}
									onClick={() =>
										void runGitAction("stage-all", () => window.omp.git.stage(undefined, tabId ?? undefined))
									}
									className="text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
								>
									{t("gitOps.stageAll")}
								</button>
								{gitStatus.staged.length > 0 && (
									<button
										type="button"
										disabled={gitBusy !== null}
										onClick={() =>
											void runGitAction("unstage-all", () =>
												window.omp.git.unstage(undefined, tabId ?? undefined),
											)
										}
										className="text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
									>
										{t("gitOps.unstageAll")}
									</button>
								)}
								<Button
									size="sm"
									variant="primary"
									className="ml-auto"
									loading={gitBusy === "commit"}
									disabled={gitBusy !== null || (!commitMessage.trim() && !amend)}
									icon={<GitCommitHorizontal size={12} />}
									onClick={() => void handleCommit()}
								>
									{amend
										? t("gitOps.amend")
										: gitStatus.staged.length > 0
											? t("gitOps.commitStaged", { count: gitStatus.staged.length })
											: t("gitOps.commitAll")}
								</Button>
							</div>
						</div>
					)}
					{!hasGitChanges && !amend && (
						<div className="flex items-center justify-end">
							<button
								type="button"
								disabled={gitBusy !== null}
								onClick={() => setAmend(true)}
								className="text-omp-xxs text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
							>
								{t("gitOps.amend")}
							</button>
						</div>
					)}
				</div>
			)}

			{error && (
				<p
					role="alert"
					className="mx-3 mb-2 break-words rounded-md bg-(--omp-tool-error-bg) px-2.5 py-1.5 text-omp-sm text-(--omp-error)"
				>
					{error}
				</p>
			)}
			{fileCount > SEARCH_THRESHOLD && (
				<div className="px-3 pb-2 pt-2">
					<PanelSearch label={t("diffPanel.search")} value={query} onChange={setQuery} />
				</div>
			)}
			{changes?.truncated && (
				<p role="status" className="px-3 pb-2 text-omp-xs text-(--omp-warning)">
					{t("diffPanel.listLimited")}
				</p>
			)}
			<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3">
				{loading && !changes ? (
					<p className="px-3 py-2 text-omp-sm text-(--omp-dim)">{t("common.loading")}</p>
				) : changes && !changes.isRepo ? (
					<PanelEmpty icon={FolderX} title={t("diffPanel.notRepoTitle")} hint={t("diffPanel.notRepo")} />
				) : changes?.files.length === 0 ? (
					<PanelEmpty
						icon={CircleCheck}
						tone="success"
						title={t("diffPanel.clean")}
						hint={t("diffPanel.cleanHint")}
					/>
				) : changes && files.length === 0 ? (
					<p className="px-3 py-6 text-center text-omp-sm text-(--omp-dim)">{t("diffPanel.noMatch")}</p>
				) : (
					files.map(file => {
						const entry = diffs.get(file.path);
						const open = expanded.has(file.path);
						const stagedEntry = stagedMap.get(file.path);
						const isStaged = stagedEntry !== undefined;
						const unstagedEntry = unstagedMap.get(file.path);
						const stagePaths = unstagedEntry?.oldPath ? [file.path, unstagedEntry.oldPath] : [file.path];
						const unstagePaths = stagedEntry?.oldPath
							? [file.path, stagedEntry.oldPath]
							: file.oldPath
								? [file.path, file.oldPath]
								: [file.path];
						return (
							<div key={file.path} data-change-path={file.path}>
								<DiffFileCard
									expanded={open}
									onToggle={() => toggle(file.path)}
									onContextMenu={
										root ? event => showPathMenu(event, `${root}/${file.path}`, tabId) : undefined
									}
									leading={<ChangeBadge kind={gitChangeKind(file.status)} />}
									label={<FileLabel path={file.path} oldPath={file.oldPath} />}
									trailing={
										<span className="flex items-center gap-1">
											{entry?.state === "ready" && entry.diff.kind === "text" ? (
												<DiffStat adds={entry.adds} removes={entry.removes} />
											) : null}
											{hasNativeGit && gitStatus?.isRepo && (
												<>
													{isStaged && (
														<span
															title={t("gitOps.staged")}
															className="inline-flex items-center text-(--omp-success)"
														>
															<Check size={11} />
														</span>
													)}
													{(!isStaged || unstagedEntry) && (
														<button
															type="button"
															disabled={gitBusy !== null}
															aria-label={t("gitOps.stage")}
															title={t("gitOps.stage")}
															onClick={event => {
																event.stopPropagation();
																void runGitAction(`stage:${file.path}`, () =>
																	window.omp.git.stage(stagePaths, tabId ?? undefined),
																);
															}}
															className="omp-pressable flex size-5 items-center justify-center rounded text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
														>
															<Plus size={11} />
														</button>
													)}
													{isStaged && (
														<button
															type="button"
															disabled={gitBusy !== null}
															aria-label={t("gitOps.unstage")}
															title={t("gitOps.unstage")}
															onClick={event => {
																event.stopPropagation();
																void runGitAction(`unstage:${file.path}`, () =>
																	window.omp.git.unstage(unstagePaths, tabId ?? undefined),
																);
															}}
															className="omp-pressable flex size-5 items-center justify-center rounded text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
														>
															<Minus size={11} />
														</button>
													)}
													{unstagedEntry && (
														<button
															type="button"
															disabled={gitBusy !== null}
															aria-label={t("gitOps.discard")}
															title={t("gitOps.discard")}
															onClick={event => {
																event.stopPropagation();
																setPendingDiscard({
																	path: file.path,
																	untracked: Boolean(unstagedEntry.untracked),
																});
															}}
															className="omp-pressable flex size-5 items-center justify-center rounded text-(--omp-dim) hover:bg-(--omp-error-dim) hover:text-(--omp-error)"
														>
															<Undo2 size={11} />
														</button>
													)}
												</>
											)}
										</span>
									}
								>
									{!entry || entry.state === "loading" ? (
										<p className="px-4 py-2 text-omp-sm text-(--omp-dim)">{t("common.loading")}</p>
									) : entry.state === "error" ? (
										<p role="alert" className="break-words px-4 py-2 text-omp-sm text-(--omp-error)">
											{entry.error}
										</p>
									) : entry.diff.kind === "text" ? (
										<>
											<DiffBody diff={entry.diff.diff} filePath={entry.diff.path} split={split} />
											{entry.diff.truncated && (
												<p className="px-4 py-1.5 text-omp-xs text-(--omp-warning)">
													{t("diffPanel.previewLimited")}
												</p>
											)}
										</>
									) : (
										<p className="px-4 py-2 text-omp-sm text-(--omp-dim)">
											{t(`diffPanel.kind.${entry.diff.kind}`)}
										</p>
									)}
								</DiffFileCard>
							</div>
						);
					})
				)}
			</div>
			<ConfirmDialog
				open={pendingDiscard !== null}
				title={t("gitOps.discard")}
				message={pendingDiscard ? t("gitOps.discardConfirm", { path: pendingDiscard.path }) : ""}
				confirmLabel={t("gitOps.discard")}
				onCancel={() => setPendingDiscard(null)}
				onConfirm={() => {
					const target = pendingDiscard;
					setPendingDiscard(null);
					if (!target) return;
					void runGitAction(
						`discard:${target.path}`,
						() => window.omp.git.discard(target.path, target.untracked, tabId ?? undefined),
						t("gitOps.discarded"),
					);
				}}
			/>
		</div>
	);
}
