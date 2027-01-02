import {
	Brain,
	ChevronDown,
	ChevronRight,
	FileCode2,
	GitCommitHorizontal,
	History,
	Lock,
	Pencil,
	RefreshCw,
	RotateCcw,
	Save,
	ShieldAlert,
	Unlock,
	X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotBrainCommit, BotBrainFileEntry } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { useBotHostStore } from "../../stores/bot-host";
import { toast } from "../../stores/toast";
import { Button, ConfirmDialog, Input, Spinner, TextArea } from "../common";
import { Glide } from "../common/Glide";
import { formatAttachmentSize } from "./BotAttachments";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotBrainPanelProps {
	onDirtyChange?: (dirty: boolean) => void;
}

type BrainTab = "files" | "history";

function isProtectedBrainFile(entry: Pick<BotBrainFileEntry, "path" | "protected">): boolean {
	if (entry.protected) return true;
	const base = entry.path.split("/").pop()?.toLowerCase() ?? "";
	return base === "soul.md" || base === "advisor.md";
}

function isSoulFilePath(filePath: string): boolean {
	return (filePath.split("/").pop()?.toLowerCase() ?? "") === "soul.md";
}

export function BotBrainPanel({ onDirtyChange }: BotBrainPanelProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(s => s.hostMode);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const connectionUrl = useBotHostStore(s => s.connection?.baseUrl ?? "");
	const isRemoteDisconnected = hostMode !== "local" && !connected && connectionState !== "connected";
	const loadBrainFiles = useBotHostStore(s => s.loadBrainFiles);
	const readBrainFile = useBotHostStore(s => s.readBrainFile);
	const writeBrainFile = useBotHostStore(s => s.writeBrainFile);
	const loadBrainCommits = useBotHostStore(s => s.loadBrainCommits);
	const diffBrainCommit = useBotHostStore(s => s.diffBrainCommit);
	const revertBrainCommit = useBotHostStore(s => s.revertBrainCommit);

	const [tab, setTab] = useState<BrainTab>("files");
	const [files, setFiles] = useState<BotBrainFileEntry[]>([]);
	const [commits, setCommits] = useState<BotBrainCommit[]>([]);
	const [loadingFiles, setLoadingFiles] = useState(true);
	const [loadingCommits, setLoadingCommits] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [fileContent, setFileContent] = useState("");
	const [draftContent, setDraftContent] = useState("");
	const [readingFile, setReadingFile] = useState(false);
	const [editing, setEditing] = useState(false);
	const [unlockedProtectedPath, setUnlockedProtectedPath] = useState<string | null>(null);
	const [unlockConfirmPath, setUnlockConfirmPath] = useState<string | null>(null);
	const [commitMessage, setCommitMessage] = useState("");
	const [saving, setSaving] = useState(false);

	const [expandedCommitSha, setExpandedCommitSha] = useState<string | null>(null);
	const [diffBySha, setDiffBySha] = useState<Record<string, string>>({});
	const [loadingDiffSha, setLoadingDiffSha] = useState<string | null>(null);
	const [revertTarget, setRevertTarget] = useState<BotBrainCommit | null>(null);
	const [reverting, setReverting] = useState(false);
	const [pendingSwitchAction, setPendingSwitchAction] = useState<(() => void) | null>(null);

	const mountedRef = useRef(true);
	const filesSeqRef = useRef(0);
	const readSeqRef = useRef(0);
	const commitsSeqRef = useRef(0);
	const diffSeqRef = useRef(0);
	const hostEpochRef = useRef(0);
	const savingRef = useRef(false);
	const revertingRef = useRef(false);
	const onDirtyChangeRef = useRef(onDirtyChange);
	onDirtyChangeRef.current = onDirtyChange;

	const isDirty = editing && draftContent !== fileContent;

	useEffect(() => {
		onDirtyChangeRef.current?.(isDirty);
	}, [isDirty]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			onDirtyChangeRef.current?.(false);
			filesSeqRef.current += 1;
			readSeqRef.current += 1;
			commitsSeqRef.current += 1;
			diffSeqRef.current += 1;
		};
	}, []);

	const refreshFiles = useCallback(async () => {
		if (isRemoteDisconnected) {
			setLoadingFiles(false);
			return;
		}
		const seq = ++filesSeqRef.current;
		setLoadingFiles(true);
		setError(null);
		try {
			const list = await loadBrainFiles();
			if (!mountedRef.current || seq !== filesSeqRef.current) return;
			setFiles(list);
		} catch (err) {
			if (!mountedRef.current || seq !== filesSeqRef.current) return;
			setError(botErrorMessage(err));
		} finally {
			if (mountedRef.current && seq === filesSeqRef.current) setLoadingFiles(false);
		}
	}, [isRemoteDisconnected, loadBrainFiles]);

	const refreshCommits = useCallback(async () => {
		if (isRemoteDisconnected) {
			setLoadingCommits(false);
			return;
		}
		const seq = ++commitsSeqRef.current;
		setLoadingCommits(true);
		setError(null);
		try {
			const list = await loadBrainCommits(30);
			if (!mountedRef.current || seq !== commitsSeqRef.current) return;
			setCommits(list);
		} catch (err) {
			if (!mountedRef.current || seq !== commitsSeqRef.current) return;
			setError(botErrorMessage(err));
		} finally {
			if (mountedRef.current && seq === commitsSeqRef.current) setLoadingCommits(false);
		}
	}, [isRemoteDisconnected, loadBrainCommits]);

	const openFileNow = useCallback(
		async (relPath: string) => {
			const seq = ++readSeqRef.current;
			setSelectedPath(relPath);
			setEditing(false);
			setUnlockedProtectedPath(null);
			setCommitMessage("");
			setReadingFile(true);
			setError(null);
			try {
				const content = await readBrainFile(relPath);
				if (!mountedRef.current || seq !== readSeqRef.current) return;
				setFileContent(content);
				setDraftContent(content);
			} catch (err) {
				if (!mountedRef.current || seq !== readSeqRef.current) return;
				setError(botErrorMessage(err));
			} finally {
				if (mountedRef.current && seq === readSeqRef.current) setReadingFile(false);
			}
		},
		[readBrainFile],
	);

	// Reset local editor/selection state ONLY when switching hosts (never on transient WS disconnect/reconnect).
	const hostScopeKey = `${hostMode}:${connectionUrl}`;
	const prevHostScopeRef = useRef(hostScopeKey);
	useEffect(() => {
		if (prevHostScopeRef.current === hostScopeKey) return;
		prevHostScopeRef.current = hostScopeKey;
		hostEpochRef.current += 1;
		filesSeqRef.current += 1;
		readSeqRef.current += 1;
		commitsSeqRef.current += 1;
		diffSeqRef.current += 1;
		setSelectedPath(null);
		setFileContent("");
		setDraftContent("");
		setReadingFile(false);
		setEditing(false);
		setUnlockedProtectedPath(null);
		setUnlockConfirmPath(null);
		setCommitMessage("");
		setExpandedCommitSha(null);
		setDiffBySha({});
		setLoadingDiffSha(null);
		setRevertTarget(null);
		setPendingSwitchAction(null);
	}, [hostScopeKey]);

	// Refresh brain file list and commit history on mount, host change, or reconnect without wiping active editor drafts.
	// biome-ignore lint/correctness/useExhaustiveDependencies: hostScopeKey triggers refresh when host switches even while connected
	useEffect(() => {
		if (isRemoteDisconnected) return;
		void refreshFiles();
		void refreshCommits();
	}, [hostScopeKey, isRemoteDisconnected, refreshFiles, refreshCommits]);

	const selectedEntry = useMemo(
		() =>
			selectedPath
				? (files.find(f => f.path === selectedPath) ?? { path: selectedPath, size: 0, updatedAt: 0 })
				: null,
		[files, selectedPath],
	);
	const selectedProtected = selectedEntry ? isProtectedBrainFile(selectedEntry) : false;
	const selectedUnlocked = selectedPath !== null && unlockedProtectedPath === selectedPath;

	const runWithDirtyCheck = (action: () => void) => {
		if (isDirty) {
			setPendingSwitchAction(() => action);
			return;
		}
		action();
	};

	const handleSelectFile = (entry: BotBrainFileEntry) => {
		if (entry.path === selectedPath) return;
		runWithDirtyCheck(() => {
			void openFileNow(entry.path);
		});
	};

	const handleSave = async () => {
		if (!selectedPath || !editing || savingRef.current || isRemoteDisconnected) return;
		if (selectedProtected && !selectedUnlocked) return;
		const epoch = hostEpochRef.current;
		const targetPath = selectedPath;
		const nextContent = draftContent;
		savingRef.current = true;
		setSaving(true);
		setError(null);
		try {
			const res = await writeBrainFile(targetPath, nextContent, {
				...(commitMessage.trim() ? { commitMessage: commitMessage.trim() } : {}),
				...(selectedProtected ? { allowProtectedSoul: true, allowSoulEdit: true } : {}),
			});
			if (!mountedRef.current || epoch !== hostEpochRef.current) return;
			if (res.ok === false || res.error) {
				setError(res.error || t("bots.error.generic"));
				return;
			}
			setFileContent(nextContent);
			setEditing(false);
			setCommitMessage("");
			toast({ variant: "success", message: t("bots.brain.savedToast", { path: targetPath }) });
			await Promise.all([refreshFiles(), refreshCommits()]);
		} catch (err) {
			if (mountedRef.current && epoch === hostEpochRef.current) setError(botErrorMessage(err));
		} finally {
			savingRef.current = false;
			if (mountedRef.current) setSaving(false);
		}
	};

	const handleToggleDiff = async (commit: BotBrainCommit) => {
		if (expandedCommitSha === commit.sha) {
			setExpandedCommitSha(null);
			return;
		}
		setExpandedCommitSha(commit.sha);
		if (commit.sha in diffBySha || isRemoteDisconnected) return;
		const seq = ++diffSeqRef.current;
		setLoadingDiffSha(commit.sha);
		setError(null);
		try {
			const diff = await diffBrainCommit(commit.sha);
			if (!mountedRef.current || seq !== diffSeqRef.current) return;
			setDiffBySha(prev => ({ ...prev, [commit.sha]: diff }));
		} catch (err) {
			if (!mountedRef.current || seq !== diffSeqRef.current) return;
			setError(botErrorMessage(err));
		} finally {
			if (mountedRef.current && seq === diffSeqRef.current) setLoadingDiffSha(null);
		}
	};

	const handleConfirmRevert = async () => {
		if (!revertTarget || revertingRef.current || isRemoteDisconnected) return;
		const epoch = hostEpochRef.current;
		const target = revertTarget;
		const reopenPath = selectedPath;
		revertingRef.current = true;
		setReverting(true);
		setError(null);
		try {
			const res = await revertBrainCommit(target.sha);
			if (!mountedRef.current || epoch !== hostEpochRef.current) return;
			if (!res.ok) {
				setError(res.error || res.message || t("bots.error.generic"));
				return;
			}
			setRevertTarget(null);
			toast({ variant: "success", message: t("bots.brain.revertedToast", { sha: target.shortSha }) });
			await Promise.all([refreshFiles(), refreshCommits()]);
			if (mountedRef.current && epoch === hostEpochRef.current && reopenPath) {
				await openFileNow(reopenPath);
			}
		} catch (err) {
			if (mountedRef.current && epoch === hostEpochRef.current) setError(botErrorMessage(err));
		} finally {
			revertingRef.current = false;
			if (mountedRef.current) setReverting(false);
		}
	};

	return (
		<section className="flex h-full min-h-0 flex-col gap-2.5 overflow-hidden p-3" data-bot-brain-panel="">
			<div className="flex shrink-0 items-start justify-between gap-2">
				<div className="min-w-0">
					<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Brain size={13} className="shrink-0 text-(--omp-accent)" />
						<h3 className="truncate">{t("bots.brain.title")}</h3>
					</div>
					<p className="mt-0.5 text-omp-xxs leading-snug text-(--omp-muted)">{t("bots.brain.subtitle")}</p>
				</div>
				<button
					type="button"
					disabled={loadingFiles || loadingCommits || isRemoteDisconnected}
					aria-label={t("common.refresh")}
					title={t("common.refresh")}
					onClick={() => {
						void refreshFiles();
						void refreshCommits();
					}}
					className="shrink-0 rounded-md p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-50"
				>
					<RefreshCw size={12} className={cx((loadingFiles || loadingCommits) && "animate-spin")} />
				</button>
			</div>

			<div className="omp-segmented relative flex shrink-0 items-center gap-0.5 border border-(--omp-border-muted)/80 p-0.5">
				<Glide activeKey={tab} selector='[aria-pressed="true"]' variant="thumb" />
				<button
					type="button"
					data-brain-tab="files"
					aria-pressed={tab === "files"}
					onClick={() => setTab("files")}
					className={cx(
						"relative z-1 flex flex-1 items-center justify-center gap-1 rounded-[8px] px-2 py-1 text-omp-xxs font-medium transition-colors",
						tab === "files" ? "text-(--omp-text)" : "text-(--omp-muted) hover:text-(--omp-text)",
					)}
				>
					<FileCode2 size={11} />
					<span>{t("bots.brain.filesTitle")}</span>
					<span className="font-mono text-omp-xxs opacity-70 tabular-nums">{files.length}</span>
				</button>
				<button
					type="button"
					data-brain-tab="history"
					aria-pressed={tab === "history"}
					onClick={() => {
						if (tab === "history") return;
						runWithDirtyCheck(() => {
							setDraftContent(fileContent);
							setTab("history");
							if (commits.length === 0) void refreshCommits();
						});
					}}
					className={cx(
						"relative z-1 flex flex-1 items-center justify-center gap-1 rounded-[8px] px-2 py-1 text-omp-xxs font-medium transition-colors",
						tab === "history" ? "text-(--omp-text)" : "text-(--omp-muted) hover:text-(--omp-text)",
					)}
				>
					<History size={11} />
					<span>{t("bots.brain.historyTitle")}</span>
					<span className="font-mono text-omp-xxs opacity-70 tabular-nums">{commits.length}</span>
				</button>
			</div>

			{error && (
				<div className="shrink-0">
					<BotActionError message={error} onDismiss={() => setError(null)} />
				</div>
			)}

			{tab === "files" ? (
				<div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pr-0.5">
					<div className="omp-bot-card shrink-0 overflow-hidden">
						{loadingFiles && files.length === 0 ? (
							<div className="flex items-center justify-center gap-1.5 py-4 text-omp-xxs text-(--omp-muted)">
								<Spinner size="sm" />
								<span>{t("common.loading")}</span>
							</div>
						) : files.length === 0 ? (
							<div className="px-3 py-4 text-center text-omp-xxs text-(--omp-muted)">
								{t("bots.brain.filesEmpty")}
							</div>
						) : (
							<div className="max-h-48 divide-y divide-(--omp-border-muted) overflow-y-auto">
								{files.map(entry => {
									const protectedFile = isProtectedBrainFile(entry);
									const isSelected = selectedPath === entry.path;
									return (
										<button
											key={entry.path}
											type="button"
											data-brain-file={entry.path}
											aria-current={isSelected ? "true" : undefined}
											onClick={() => handleSelectFile(entry)}
											className={cx(
												"flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-omp-xs transition-colors hover:bg-(--omp-selected-bg)",
												isSelected && "bg-(--omp-accent-dim) text-(--omp-accent)",
											)}
										>
											<span className="flex min-w-0 items-center gap-1.5">
												{protectedFile ? (
													<Lock size={11} className="shrink-0 text-(--omp-warning)" />
												) : (
													<FileCode2 size={11} className="shrink-0 text-(--omp-muted)" />
												)}
												<span className="truncate font-mono text-omp-xxs">{entry.path}</span>
											</span>
											<span className="flex shrink-0 items-center gap-1.5">
												{protectedFile && (
													<span className="rounded-full bg-(--omp-warning-dim) px-1.5 py-0.5 text-omp-xxs font-medium text-(--omp-warning)">
														{t("bots.brain.soulProtectedBadge")}
													</span>
												)}
												<span className="font-mono text-omp-xxs text-(--omp-dim) tabular-nums">
													{formatAttachmentSize(entry.size)}
												</span>
											</span>
										</button>
									);
								})}
							</div>
						)}
					</div>

					{selectedPath ? (
						<div className="omp-bot-card flex min-h-0 flex-1 flex-col gap-2 p-2.5">
							<div className="flex items-center justify-between gap-2">
								<span className="min-w-0 truncate font-mono text-omp-xxs font-semibold text-(--omp-text)">
									{selectedPath}
									{isDirty && " *"}
								</span>
								<div className="flex shrink-0 items-center gap-1">
									{!editing ? (
										selectedProtected && !selectedUnlocked ? (
											<Button
												type="button"
												size="sm"
												variant="secondary"
												data-brain-unlock=""
												disabled={readingFile || isRemoteDisconnected}
												onClick={() => setUnlockConfirmPath(selectedPath)}
											>
												<Unlock size={11} className="mr-1" />
												{isSoulFilePath(selectedPath)
													? t("bots.brain.soulUnlockAction")
													: t("bots.brain.protectedUnlockAction", { path: selectedPath })}
											</Button>
										) : (
											<Button
												type="button"
												size="sm"
												variant="secondary"
												data-brain-edit=""
												disabled={readingFile || isRemoteDisconnected}
												onClick={() => {
													setDraftContent(fileContent);
													setEditing(true);
												}}
											>
												<Pencil size={11} className="mr-1" />
												{t("bots.brain.edit")}
											</Button>
										)
									) : (
										<Button
											type="button"
											size="sm"
											variant="ghost"
											disabled={saving}
											onClick={() => {
												setDraftContent(fileContent);
												setEditing(false);
												setCommitMessage("");
											}}
										>
											<X size={11} className="mr-1" />
											{t("common.cancel")}
										</Button>
									)}
								</div>
							</div>

							{selectedProtected && !selectedUnlocked && (
								<div className="flex items-start gap-1.5 rounded-lg border border-(--omp-warning)/30 bg-(--omp-warning-dim) px-2 py-1.5 text-omp-xxs text-(--omp-warning)">
									<ShieldAlert size={12} className="mt-0.5 shrink-0" />
									<span>
										{isSoulFilePath(selectedPath)
											? t("bots.brain.soulProtectedHint")
											: t("bots.brain.protectedHint", { path: selectedPath })}
									</span>
								</div>
							)}

							{readingFile ? (
								<div className="flex flex-1 items-center justify-center py-8">
									<Spinner size="sm" />
								</div>
							) : editing ? (
								<div className="flex min-h-0 flex-1 flex-col gap-2">
									<TextArea
										aria-label={selectedPath}
										data-brain-editor=""
										rows={10}
										value={draftContent}
										onChange={event => setDraftContent(event.target.value)}
										className="min-h-36 flex-1 font-mono text-omp-xxs leading-relaxed"
									/>
									<Input
										fieldSize="xs"
										data-brain-commit-msg=""
										value={commitMessage}
										onChange={event => setCommitMessage(event.target.value)}
										placeholder={t("bots.brain.commitMessagePlaceholder")}
										className="min-h-7"
									/>
									<div className="flex justify-end">
										<Button
											type="button"
											size="sm"
											variant="primary"
											data-brain-save=""
											disabled={saving || !isDirty || isRemoteDisconnected}
											onClick={() => void handleSave()}
										>
											{saving ? <Spinner size="sm" className="mr-1" /> : <Save size={11} className="mr-1" />}
											{saving ? t("bots.brain.saving") : t("bots.brain.saveAndCommit")}
										</Button>
									</div>
								</div>
							) : (
								<pre
									data-brain-preview=""
									className="min-h-24 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) p-2.5 font-mono text-omp-xxs leading-relaxed text-(--omp-text-secondary)"
								>
									{fileContent}
								</pre>
							)}
						</div>
					) : (
						<div className="omp-bot-card px-3 py-6 text-center text-omp-xxs text-(--omp-muted)">
							{t("bots.brain.selectFile")}
						</div>
					)}
				</div>
			) : (
				<div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pr-0.5">
					{loadingCommits && commits.length === 0 ? (
						<div className="flex items-center justify-center gap-1.5 py-6 text-omp-xxs text-(--omp-muted)">
							<Spinner size="sm" />
							<span>{t("common.loading")}</span>
						</div>
					) : commits.length === 0 ? (
						<div className="omp-bot-card px-3 py-6 text-center text-omp-xxs text-(--omp-muted)">
							{t("bots.brain.historyEmpty")}
						</div>
					) : (
						commits.map(commit => {
							const isExpanded = expandedCommitSha === commit.sha;
							const diffText = diffBySha[commit.sha];
							const isLoadingDiff = loadingDiffSha === commit.sha;
							return (
								<div
									key={commit.sha}
									data-brain-commit={commit.sha}
									className="omp-bot-card overflow-hidden text-omp-xxs"
								>
									<div className="flex items-start justify-between gap-2 px-2.5 py-2">
										<div className="min-w-0 flex-1">
											<div className="flex items-center gap-1.5">
												<GitCommitHorizontal size={11} className="shrink-0 text-(--omp-accent)" />
												<span className="truncate font-medium text-(--omp-text)">{commit.message}</span>
											</div>
											<div className="mt-0.5 flex flex-wrap items-center gap-2 text-(--omp-dim)">
												<span className="font-mono">{commit.shortSha}</span>
												{commit.author && <span className="truncate">{commit.author}</span>}
												{commit.date && <span>{commit.date}</span>}
											</div>
											{commit.files && commit.files.length > 0 && (
												<div className="mt-0.5 truncate font-mono text-(--omp-muted)">
													{commit.files.join(", ")}
												</div>
											)}
										</div>
										<div className="flex shrink-0 items-center gap-1">
											<button
												type="button"
												data-brain-diff-btn={commit.sha}
												aria-expanded={isExpanded}
												onClick={() => void handleToggleDiff(commit)}
												className="inline-flex items-center gap-0.5 rounded-md border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs text-(--omp-muted) hover:text-(--omp-text)"
											>
												{isExpanded ? <ChevronDown size={10} /> : <ChevronRight size={10} />}
												<span>{t("bots.brain.viewDiff")}</span>
											</button>
											<button
												type="button"
												data-brain-revert-btn={commit.sha}
												disabled={reverting || isRemoteDisconnected}
												title={t("bots.brain.revertCheckpoint")}
												aria-label={t("bots.brain.revertCheckpoint")}
												onClick={() => runWithDirtyCheck(() => setRevertTarget(commit))}
												className="rounded-md border border-(--omp-border-muted) p-1 text-(--omp-muted) hover:border-(--omp-warning)/50 hover:text-(--omp-warning) disabled:opacity-50"
											>
												<RotateCcw size={10} />
											</button>
										</div>
									</div>
									{isExpanded && (
										<div
											data-brain-diff-view={commit.sha}
											className="border-t border-(--omp-border-muted) bg-(--omp-input-bg) p-2"
										>
											{isLoadingDiff ? (
												<div className="flex items-center gap-1.5 py-2 text-(--omp-muted)">
													<Spinner size="sm" />
													<span>{t("common.loading")}</span>
												</div>
											) : diffText?.trim() ? (
												<pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words font-mono text-omp-xxs leading-relaxed text-(--omp-text-secondary)">
													{diffText}
												</pre>
											) : (
												<div className="py-1 text-(--omp-muted)">{t("bots.brain.diffEmpty")}</div>
											)}
										</div>
									)}
								</div>
							);
						})
					)}
				</div>
			)}

			<ConfirmDialog
				open={workspaceActive && unlockConfirmPath !== null}
				title={
					unlockConfirmPath && isSoulFilePath(unlockConfirmPath)
						? t("bots.brain.soulUnlockTitle")
						: t("bots.brain.protectedUnlockTitle", { path: unlockConfirmPath ?? "" })
				}
				message={
					unlockConfirmPath && isSoulFilePath(unlockConfirmPath)
						? t("bots.brain.soulUnlockConfirm")
						: t("bots.brain.protectedUnlockConfirm", { path: unlockConfirmPath ?? "" })
				}
				confirmLabel={
					unlockConfirmPath && isSoulFilePath(unlockConfirmPath)
						? t("bots.brain.soulUnlockAction")
						: t("bots.brain.protectedUnlockAction", { path: unlockConfirmPath ?? "" })
				}
				cancelLabel={t("common.cancel")}
				onCancel={() => setUnlockConfirmPath(null)}
				onConfirm={() => {
					const pathToUnlock = unlockConfirmPath;
					setUnlockConfirmPath(null);
					if (pathToUnlock) {
						setUnlockedProtectedPath(pathToUnlock);
						setDraftContent(fileContent);
						setEditing(true);
					}
				}}
			/>

			<ConfirmDialog
				open={workspaceActive && revertTarget !== null}
				busy={reverting}
				confirmDisabled={isRemoteDisconnected}
				title={t("bots.brain.revertTitle", { sha: revertTarget?.shortSha ?? "" })}
				message={t("bots.brain.revertConfirm", { sha: revertTarget?.shortSha ?? "" })}
				confirmLabel={t("bots.brain.revertCheckpoint")}
				cancelLabel={t("common.cancel")}
				onCancel={() => {
					if (!reverting) setRevertTarget(null);
				}}
				onConfirm={() => void handleConfirmRevert()}
			/>

			<ConfirmDialog
				open={workspaceActive && pendingSwitchAction !== null}
				title={t("bots.unsavedChangesTitle")}
				message={t("bots.unsavedFileChangesMessage")}
				confirmLabel={t("bots.discardChanges")}
				cancelLabel={t("common.cancel")}
				onCancel={() => setPendingSwitchAction(null)}
				onConfirm={() => {
					const next = pendingSwitchAction;
					setPendingSwitchAction(null);
					setEditing(false);
					next?.();
				}}
			/>
		</section>
	);
}
