import {
	Activity,
	AlertTriangle,
	ArrowUpCircle,
	Check,
	Clipboard,
	Container,
	Download,
	Eye,
	FileText,
	Folder,
	FolderUp,
	Hand,
	Maximize2,
	Play,
	RefreshCw,
	RotateCw,
	Square,
	Terminal,
	Trash2,
	Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotFileEntry, BotProfile } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, Spinner, TextArea } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";

export interface BotComputerPanelProps {
	bot: BotProfile;
	onOpenSettings: () => void;
}

function displayWorkspacePath(raw: string): string {
	return raw.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

function formatElapsedTime(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1000));
	const hours = Math.floor(totalSec / 3600);
	const mins = Math.floor((totalSec % 3600) / 60);
	const secs = totalSec % 60;
	if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
	return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function BotComputerPanel({ bot, onOpenSettings }: BotComputerPanelProps) {
	const t = useT();
	const hostMode = useBotHostStore(s => s.hostMode);
	const computer = useBotHostStore(s => s.computers[bot.id]);
	const containerStats = useBotHostStore(s => s.containerStats[bot.id]);
	const filesByDir = useBotHostStore(s => s.filesCache[bot.id]);
	const refreshContainerStats = useBotHostStore(s => s.refreshContainerStats);
	const startComputer = useBotHostStore(s => s.startComputer);
	const stopComputer = useBotHostStore(s => s.stopComputer);
	const restartComputer = useBotHostStore(s => s.restartComputer);
	const recreateComputer = useBotHostStore(s => s.recreateComputer);
	const takeover = useBotHostStore(s => s.takeover);
	const release = useBotHostStore(s => s.release);
	const createVncUrl = useBotHostStore(s => s.createVncUrl);
	const createWatchVncUrl = useBotHostStore(s => s.createWatchVncUrl);
	const readClipboard = useBotHostStore(s => s.readClipboard);
	const writeClipboard = useBotHostStore(s => s.writeClipboard);
	const listFiles = useBotHostStore(s => s.listFiles);
	const readFile = useBotHostStore(s => s.readFile);
	const writeFile = useBotHostStore(s => s.writeFile);
	const downloadFile = useBotHostStore(s => s.downloadFile);
	const runTerminal = useBotHostStore(s => s.runTerminal);

	const [vncUrl, setVncUrl] = useState<string | null>(null);
	const [vncLoading, setVncLoading] = useState(false);
	const [vncExpanded, setVncExpanded] = useState(false);
	const [takeoverConfirmOpen, setTakeoverConfirmOpen] = useState(false);
	const [vncError, setVncError] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [containerBusy, setContainerBusy] = useState(false);
	const [statsLoading, setStatsLoading] = useState(false);
	const [recreateConfirm, setRecreateConfirm] = useState<{ open: boolean; pull: boolean }>({
		open: false,
		pull: false,
	});

	const [currentDir, setCurrentDir] = useState(".");
	const [selectedFile, setSelectedFile] = useState("");
	const [fileContent, setFileContent] = useState("");
	const [fileDirty, setFileDirty] = useState(false);
	const [fileLoading, setFileLoading] = useState(false);
	const [fileError, setFileError] = useState<string | null>(null);
	const uploadInputRef = useRef<HTMLInputElement>(null);

	const [clipboardOpen, setClipboardOpen] = useState(false);
	const [clipboardText, setClipboardText] = useState("");
	const [clipboardSaved, setClipboardSaved] = useState(false);
	const clipboardSavedTimerRef = useRef<number | null>(null);

	useEffect(() => {
		return () => {
			if (clipboardSavedTimerRef.current !== null) window.clearTimeout(clipboardSavedTimerRef.current);
		};
	}, []);

	const [command, setCommand] = useState("");
	const [history, setHistory] = useState<string[]>([]);
	const [historyIndex, setHistoryIndex] = useState(-1);
	const [terminalOutput, setTerminalOutput] = useState("");
	const [runningCmd, setRunningCmd] = useState(false);

	const isLocalMode = hostMode === "local";
	const effectiveProfile = computer?.profile ?? bot.containerProfile ?? "desktop";
	const isHeadless = !isLocalMode && effectiveProfile === "headless";
	const entries: BotFileEntry[] = useMemo(() => filesByDir?.[currentDir] ?? [], [filesByDir, currentDir]);

	const refreshDir = useCallback(
		async (dir: string) => {
			setFileError(null);
			try {
				await listFiles(bot.id, dir);
			} catch (err) {
				setFileError(err instanceof Error ? err.message : String(err));
			}
		},
		[bot.id, listFiles],
	);

	useEffect(() => {
		void refreshDir(currentDir);
	}, [currentDir, refreshDir]);

	const computerState = computer?.state;
	const computerTakeover = Boolean(computer?.takeover);
	const takeoverStartedAt = computer?.takeoverStartedAt ?? null;
	const [localTakeoverStart, setLocalTakeoverStart] = useState<number | null>(null);
	const [takeoverNow, setTakeoverNow] = useState(() => Date.now());

	useEffect(() => {
		if (!computerTakeover) {
			setLocalTakeoverStart(null);
			return;
		}
		setLocalTakeoverStart(prev => takeoverStartedAt ?? prev ?? Date.now());
		setTakeoverNow(Date.now());
		const timer = setInterval(() => setTakeoverNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [computerTakeover, takeoverStartedAt]);

	const effectiveTakeoverStart = takeoverStartedAt ?? localTakeoverStart;
	const takeoverElapsedLabel =
		computerTakeover && effectiveTakeoverStart != null
			? formatElapsedTime(takeoverNow - effectiveTakeoverStart)
			: null;

	const capabilities = useMemo(
		() => [
			{ id: "browser", label: t("bots.computer.capBrowser"), active: !isHeadless },
			{ id: "desktop", label: t("bots.computer.capDesktop"), active: !isHeadless && Boolean(bot.computerEnabled) },
			{ id: "act", label: t("bots.computer.capAct"), active: (bot.actMode ?? "auto") !== "off" },
			{ id: "mesh", label: t("bots.computer.capMesh"), active: Boolean(bot.crossInstance) },
		],
		[t, isHeadless, bot.computerEnabled, bot.actMode, bot.crossInstance],
	);

	const loadStats = useCallback(async () => {
		if (isLocalMode) return;
		setStatsLoading(true);
		try {
			await refreshContainerStats(bot.id);
		} catch {
			// non-fatal telemetry refresh failure
		} finally {
			setStatsLoading(false);
		}
	}, [bot.id, isLocalMode, refreshContainerStats]);

	useEffect(() => {
		if (isLocalMode || computerState !== "running") return;
		void loadStats();
	}, [isLocalMode, computerState, loadStats]);

	useEffect(() => {
		if (isLocalMode || isHeadless || computerState !== "running") {
			setVncUrl(null);
			return;
		}
		let cancelled = false;
		setVncLoading(true);
		setVncError(null);
		const loader = computerTakeover ? createVncUrl(bot.id) : createWatchVncUrl(bot.id);
		void loader
			.then(url => {
				if (!cancelled) setVncUrl(url);
			})
			.catch(err => {
				if (!cancelled) setVncError(err instanceof Error ? err.message : String(err));
			})
			.finally(() => {
				if (!cancelled) setVncLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [bot.id, isLocalMode, isHeadless, computerState, computerTakeover, createVncUrl, createWatchVncUrl]);

	const handleContainerAction = async (action: "start" | "stop" | "restart" | "recreate", pull = false) => {
		if (containerBusy) return;
		setContainerBusy(true);
		setActionError(null);
		try {
			if (action === "start") await startComputer(bot.id);
			else if (action === "stop") await stopComputer(bot.id);
			else if (action === "restart") await restartComputer(bot.id);
			else await recreateComputer(bot.id, { pull });
			await loadStats();
		} catch (err) {
			setActionError(botErrorMessage(err));
		} finally {
			setContainerBusy(false);
		}
	};

	const handleConfirmTakeover = async () => {
		setTakeoverConfirmOpen(false);
		setActionError(null);
		try {
			await takeover(bot.id, { preserveActiveRun: !isLocalMode });
		} catch (err) {
			setActionError(botErrorMessage(err));
		}
	};

	const handleRelease = async () => {
		setActionError(null);
		try {
			await release(bot.id);
		} catch (err) {
			setActionError(botErrorMessage(err));
		}
	};

	const handleOpenEntry = async (entry: BotFileEntry) => {
		if (entry.kind === "dir") {
			setCurrentDir(entry.path);
			return;
		}
		setSelectedFile(entry.path);
		setFileLoading(true);
		setFileError(null);
		try {
			const content = await readFile(bot.id, entry.path);
			setFileContent(content);
			setFileDirty(false);
		} catch (err) {
			setFileError(err instanceof Error ? err.message : String(err));
		} finally {
			setFileLoading(false);
		}
	};

	const handleSaveFile = async () => {
		if (!selectedFile) return;
		setFileLoading(true);
		setFileError(null);
		try {
			await writeFile(bot.id, selectedFile, fileContent);
			setFileDirty(false);
			await refreshDir(currentDir);
		} catch (err) {
			setFileError(err instanceof Error ? err.message : String(err));
		} finally {
			setFileLoading(false);
		}
	};

	const handleDownload = async () => {
		if (!selectedFile) return;
		setFileError(null);
		try {
			const blob = await downloadFile(bot.id, selectedFile);
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = selectedFile.split("/").pop() || "file.txt";
			a.click();
			URL.revokeObjectURL(url);
		} catch (err) {
			setFileError(botErrorMessage(err));
		}
	};

	const handleUploadFile = async (file: File) => {
		const targetPath = currentDir === "." ? file.name : `${currentDir}/${file.name}`;
		setFileError(null);
		try {
			const buf = await file.arrayBuffer();
			const bytes = new Uint8Array(buf);
			await writeFile(bot.id, targetPath, bytes);
			const isTextLike =
				(file.type.startsWith("text/") ||
					file.type === "application/json" ||
					/\.(?:txt|md|json|ya?ml|toml|jsx?|tsx?|mjs|cjs|py|rb|go|rs|sh|zsh|bash|css|html|xml|svg|csv|log|ini|conf|env)$/i.test(
						file.name,
					)) &&
				file.size <= 512 * 1024;
			if (isTextLike) {
				setSelectedFile(targetPath);
				setFileContent(new TextDecoder("utf-8").decode(bytes));
				setFileDirty(false);
			}
			await refreshDir(currentDir);
		} catch (err) {
			setFileError(botErrorMessage(err));
		}
	};

	const handleRunCommand = async () => {
		const trimmed = command.trim();
		if (!trimmed || runningCmd) return;
		setCommand("");
		setHistory(prev => [trimmed, ...prev.slice(0, 29)]);
		setHistoryIndex(-1);
		setRunningCmd(true);
		try {
			const res = await runTerminal(bot.id, trimmed);
			const nextChunk = [
				`$ ${trimmed}`,
				res.stdout.trimEnd(),
				res.stderr ? `[stderr] ${res.stderr.trimEnd()}` : "",
				res.exitCode !== 0 ? `[exit ${res.exitCode}]` : "",
			]
				.filter(Boolean)
				.join("\n");
			setTerminalOutput(prev => (prev ? `${prev}\n\n${nextChunk}` : nextChunk));
		} catch (err) {
			setTerminalOutput(
				prev =>
					`${prev ? `${prev}\n\n` : ""}$ ${trimmed}\n[error] ${err instanceof Error ? err.message : String(err)}`,
			);
		} finally {
			setRunningCmd(false);
		}
	};

	const parentDir =
		currentDir === "."
			? null
			: currentDir.includes("/")
				? currentDir.slice(0, currentDir.lastIndexOf("/")) || "."
				: ".";

	return (
		<div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
			<BotActionError message={actionError} onDismiss={() => setActionError(null)} />
			{/* Desktop / Execution Workspace Status Card */}
			<div className="omp-bot-card p-3">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div className="min-w-0">
						<div className="text-omp-xs font-semibold text-(--omp-text)">
							{t("bots.desktopTitle", { name: bot.name })}
						</div>
						<div className="truncate font-mono text-omp-xxs text-(--omp-muted)">
							{displayWorkspacePath(
								bot.workDir ||
									computer?.workDir ||
									(isLocalMode ? t("bots.localWorkspace") : t("bots.remoteOnly")),
							)}
						</div>
					</div>
					<div className="flex flex-wrap items-center gap-1.5">
						{takeoverElapsedLabel && (
							<span className="inline-flex items-center gap-1 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2 py-0.5 font-mono tabular-nums text-omp-xxs font-medium text-(--omp-warning)">
								<Hand size={11} />
								{t("bots.computer.takeoverElapsed", { time: takeoverElapsedLabel })}
							</span>
						)}
						{!isLocalMode && !isHeadless && vncUrl && (
							<Button
								size="sm"
								variant="ghost"
								aria-label={t("bots.expandDesktop")}
								onClick={() => setVncExpanded(true)}
							>
								<Maximize2 size={13} />
							</Button>
						)}
						{!isHeadless &&
							(computer?.takeover ? (
								<Button size="sm" variant="secondary" onClick={() => void handleRelease()}>
									<Play size={12} className="mr-1" />
									{t("bots.release")}
								</Button>
							) : (
								<Button size="sm" variant="secondary" onClick={() => setTakeoverConfirmOpen(true)}>
									<Hand size={12} className="mr-1" />
									{t("bots.takeover")}
								</Button>
							))}
					</div>
				</div>

				{/* Docker Container Status, Live Metrics & Lifecycle Controls */}
				{!isLocalMode && (
					<div className="omp-bot-surface-subtle mt-2.5 flex flex-col gap-2 p-2.5">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex flex-wrap items-center gap-1.5 text-omp-xxs">
								<span
									className={cx(
										"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 font-medium",
										computer?.state === "running"
											? "border-(--omp-success)/35 bg-(--omp-success-dim) text-(--omp-success)"
											: computer?.state === "error"
												? "border-(--omp-error)/35 bg-(--omp-error-dim) text-(--omp-error)"
												: "border-(--omp-border-muted) bg-(--omp-input-bg) text-(--omp-muted)",
									)}
								>
									<span
										aria-hidden="true"
										className={cx(
											"size-1.5 rounded-full",
											computer?.state === "running"
												? "bg-(--omp-success)"
												: computer?.state === "error"
													? "bg-(--omp-error)"
													: "bg-(--omp-dim)",
										)}
									/>
									{t(
										computer?.state === "running"
											? "bots.container.state.running"
											: computer?.state === "stopped"
												? "bots.container.state.stopped"
												: computer?.state === "error"
													? "bots.container.state.error"
													: "bots.container.state.missing",
									)}
								</span>
								<span className="inline-flex items-center gap-1 rounded-full border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-0.5 font-medium text-(--omp-text-secondary)">
									<Container size={11} className="text-(--omp-accent)" />
									{t(isHeadless ? "bots.container.profile.headless" : "bots.container.profile.desktop")}
								</span>
							</div>
							<button
								type="button"
								disabled={statsLoading}
								onClick={() => void loadStats()}
								aria-label={t("common.refresh")}
								className="inline-flex items-center gap-1 text-omp-xxs text-(--omp-muted) hover:text-(--omp-text)"
							>
								<RefreshCw size={11} className={cx(statsLoading && "animate-spin")} />
							</button>
						</div>

						{containerStats && computer?.state === "running" && (
							<div className="grid grid-cols-3 gap-1.5 text-omp-xxs">
								<div className="rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1">
									<div className="text-(--omp-muted)">{t("bots.container.statsCpu")}</div>
									<div className="font-mono font-medium tabular-nums text-(--omp-text)">
										{containerStats.cpuPercent !== null ? `${containerStats.cpuPercent}%` : "—"}
									</div>
								</div>
								<div className="rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1">
									<div className="text-(--omp-muted)">{t("bots.container.statsMem")}</div>
									<div className="truncate font-mono font-medium tabular-nums text-(--omp-text)">
										{containerStats.memoryUsageMb !== null
											? `${Math.round(containerStats.memoryUsageMb)}${
													containerStats.memoryLimitMb !== null
														? ` / ${Math.round(containerStats.memoryLimitMb)}`
														: ""
												} MB`
											: "—"}
									</div>
								</div>
								<div className="rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 py-1">
									<div className="text-(--omp-muted)">{t("bots.container.statsPids")}</div>
									<div className="font-mono font-medium tabular-nums text-(--omp-text)">
										{containerStats.pids !== null ? String(containerStats.pids) : "—"}
									</div>
								</div>
							</div>
						)}

						{computer?.restartRequired && (
							<div className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-warning)">
								<span className="inline-flex items-center gap-1.5">
									<AlertTriangle size={12} className="shrink-0" />
									<span>{t("bots.container.restartRequired")}</span>
								</span>
								<Button
									size="sm"
									variant="secondary"
									disabled={containerBusy}
									onClick={() => setRecreateConfirm({ open: true, pull: false })}
								>
									{t("bots.container.recreate")}
								</Button>
							</div>
						)}

						<div className="flex flex-wrap items-center gap-1.5">
							{computer?.state !== "running" ? (
								<Button
									size="sm"
									variant="secondary"
									disabled={containerBusy}
									onClick={() => void handleContainerAction("start")}
								>
									<Play size={11} className="mr-1" />
									{t("bots.container.start")}
								</Button>
							) : (
								<>
									<Button
										size="sm"
										variant="ghost"
										disabled={containerBusy}
										onClick={() => void handleContainerAction("restart")}
									>
										<RotateCw size={11} className="mr-1" />
										{t("bots.container.restart")}
									</Button>
									<Button
										size="sm"
										variant="ghost"
										disabled={containerBusy}
										onClick={() => void handleContainerAction("stop")}
									>
										<Square size={11} className="mr-1" />
										{t("bots.container.stop")}
									</Button>
								</>
							)}
							<Button
								size="sm"
								variant="ghost"
								disabled={containerBusy}
								onClick={() => setRecreateConfirm({ open: true, pull: true })}
							>
								<ArrowUpCircle size={11} className="mr-1" />
								{t("bots.container.upgrade")}
							</Button>
							{containerBusy && <Spinner size="sm" />}
						</div>
					</div>
				)}

				{/* VNC Viewport (Docker/Remote) OR Headless Card OR Local Workspace Explanation */}
				<div className="mt-2.5 flex flex-col gap-2.5">
					{isLocalMode ? (
						<div className="omp-bot-surface-subtle flex flex-col gap-2.5 p-3 text-omp-xs">
							<div className="flex items-center gap-2 font-medium text-(--omp-text)">
								<Container size={14} className="text-(--omp-accent)" />
								<span>{t("bots.localWorkspaceReady")}</span>
							</div>
							<p className="text-omp-xxs text-(--omp-muted)">{t("bots.localVncHint")}</p>
							<div>
								<Button size="sm" variant="secondary" onClick={onOpenSettings}>
									{t("bots.openDockerSettings")}
								</Button>
							</div>
						</div>
					) : isHeadless ? (
						<div className="omp-bot-surface-subtle flex flex-col gap-1.5 p-3 text-omp-xs">
							<div className="flex items-center gap-2 font-medium text-(--omp-text)">
								<Activity size={14} className="text-(--omp-accent)" />
								<span>{t("bots.container.headlessReady")}</span>
							</div>
							<p className="text-omp-xxs leading-relaxed text-(--omp-muted)">
								{t("bots.container.headlessHint")}
							</p>
						</div>
					) : computer?.state !== "running" ? (
						<div className="rounded-lg border border-dashed border-(--omp-border-muted) p-4 text-center text-omp-xs text-(--omp-muted)">
							{t("bots.computerOffline")}
						</div>
					) : vncLoading ? (
						<div className="omp-bot-surface-subtle flex h-44 items-center justify-center">
							<Spinner size="sm" />
						</div>
					) : vncError ? (
						<div className="rounded-lg border border-(--omp-error)/35 bg-(--omp-error-dim) p-3 text-omp-xs text-(--omp-error)">
							{vncError}
						</div>
					) : vncUrl ? (
						<div className="relative overflow-hidden rounded-lg border border-(--omp-border-muted) bg-black">
							<div className="flex items-center justify-between bg-(--omp-panel-bg) px-2.5 py-1 text-omp-xxs text-(--omp-muted)">
								<span className="inline-flex items-center gap-1">
									<Eye size={11} />
									{computer.takeover ? t("bots.mode.interactive") : t("bots.mode.watchOnly")}
								</span>
							</div>
							<iframe
								className={cx("h-48 w-full border-0", !computer.takeover && "pointer-events-none")}
								src={vncUrl}
								title={t("bots.desktopTitle", { name: bot.name })}
							/>
						</div>
					) : null}

					<div>
						<div className="mb-1.5 text-omp-xxs font-medium text-(--omp-text-secondary)">
							{t("bots.computer.capabilities")}
						</div>
						<div className="grid grid-cols-2 gap-1.5">
							{capabilities.map(cap => (
								<div
									key={cap.id}
									className={cx(
										"flex items-center gap-1.5 rounded-lg border px-2 py-1 text-omp-xxs",
										cap.active
											? "border-(--omp-border) bg-(--omp-bg-elevated) text-(--omp-text)"
											: "border-(--omp-border-muted) bg-(--omp-input-bg) text-(--omp-muted) opacity-75",
									)}
								>
									<span
										aria-hidden="true"
										className={cx(
											"size-1.5 shrink-0 rounded-full",
											cap.active ? "bg-(--omp-success)" : "bg-(--omp-dim)",
										)}
									/>
									<span className="truncate font-medium">{cap.label}</span>
								</div>
							))}
						</div>
					</div>
				</div>
			</div>

			{/* File Browser */}
			<div className="omp-bot-card p-3">
				<div className="flex items-center justify-between gap-2">
					<span className="text-omp-xs font-semibold text-(--omp-text)">{t("bots.filesTitle")}</span>
					<div className="flex items-center gap-1">
						{parentDir && (
							<Button
								size="sm"
								variant="ghost"
								aria-label={t("bots.parentDir")}
								onClick={() => setCurrentDir(parentDir)}
							>
								<FolderUp size={13} />
							</Button>
						)}
						<Button
							size="sm"
							variant="ghost"
							aria-label={t("bots.refreshFiles")}
							onClick={() => void refreshDir(currentDir)}
						>
							<RefreshCw size={13} />
						</Button>
						<input
							ref={uploadInputRef}
							type="file"
							className="hidden"
							onChange={event => {
								const file = event.target.files?.[0];
								if (file) void handleUploadFile(file);
								event.currentTarget.value = "";
							}}
						/>
						<Button size="sm" variant="secondary" onClick={() => uploadInputRef.current?.click()}>
							<Upload size={12} className="mr-1" />
							{t("bots.upload")}
						</Button>
					</div>
				</div>

				<div className="mt-1.5 font-mono text-omp-xxs text-[var(--omp-muted)]">{currentDir}</div>

				<div className="mt-2 flex max-h-36 flex-col divide-y divide-[var(--omp-border-muted)] overflow-y-auto rounded-lg border border-[var(--omp-border)] bg-[var(--omp-input-bg)]">
					{entries.length === 0 ? (
						<div className="p-2.5 text-center text-omp-xs text-[var(--omp-muted)]">{t("bots.noFiles")}</div>
					) : (
						entries.map(entry => (
							<button
								key={entry.path}
								type="button"
								onClick={() => void handleOpenEntry(entry)}
								className={cx(
									"flex items-center justify-between gap-2 px-2.5 py-1.5 text-left text-omp-xs hover:bg-[var(--omp-selected-bg)]",
									selectedFile === entry.path && "bg-(--omp-accent-dim) text-(--omp-accent)",
								)}
							>
								<span className="flex min-w-0 items-center gap-1.5">
									{entry.kind === "dir" ? (
										<Folder size={13} className="shrink-0 text-(--omp-accent)" />
									) : (
										<FileText size={13} className="shrink-0 text-[var(--omp-muted)]" />
									)}
									<span className="truncate font-mono">{entry.name}</span>
								</span>
								{entry.kind !== "dir" && (
									<span className="shrink-0 font-mono text-omp-xxs text-[var(--omp-dim)]">{entry.size}B</span>
								)}
							</button>
						))
					)}
				</div>

				{fileError && (
					<div className="mt-2 rounded-lg border border-(--omp-error)/35 bg-(--omp-error-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-error)">
						{fileError}
					</div>
				)}

				{selectedFile && (
					<div className="mt-2.5 flex flex-col gap-1.5">
						<div className="flex items-center justify-between gap-2">
							<span className="truncate font-mono text-omp-xxs text-[var(--omp-text-secondary)]">
								{selectedFile}
							</span>
							<div className="flex items-center gap-1">
								<Button
									size="sm"
									variant="ghost"
									aria-label={t("bots.download")}
									onClick={() => void handleDownload()}
								>
									<Download size={12} />
								</Button>
								<Button
									size="sm"
									variant="primary"
									disabled={!fileDirty || fileLoading}
									onClick={() => void handleSaveFile()}
								>
									{t("bots.write")}
								</Button>
							</div>
						</div>
						<TextArea
							rows={5}
							value={fileContent}
							onChange={event => {
								setFileContent(event.target.value);
								setFileDirty(true);
							}}
							className="font-mono text-omp-xxs"
						/>
					</div>
				)}
			</div>

			{/* Collapsible Clipboard (for Docker / Remote) */}
			{!isLocalMode && (
				<div className="omp-bot-card p-3">
					<button
						type="button"
						onClick={() => setClipboardOpen(prev => !prev)}
						className="flex w-full items-center justify-between text-omp-xs font-semibold text-(--omp-text)"
					>
						<span className="inline-flex items-center gap-1.5">
							<Clipboard size={13} />
							{t("bots.clipboard")}
						</span>
						<span className="text-omp-xxs text-(--omp-muted)">{clipboardOpen ? "−" : "+"}</span>
					</button>
					{clipboardOpen && (
						<div className="mt-2 flex flex-col gap-2">
							<TextArea
								rows={2}
								value={clipboardText}
								onChange={event => setClipboardText(event.target.value)}
							/>
							<div className="flex justify-end gap-1.5">
								<Button
									size="sm"
									variant="secondary"
									onClick={() => {
										setActionError(null);
										void readClipboard(bot.id)
											.then(setClipboardText)
											.catch(err => setActionError(botErrorMessage(err)));
									}}
								>
									{t("bots.read")}
								</Button>
								<Button
									size="sm"
									variant="primary"
									onClick={() => {
										setActionError(null);
										void writeClipboard(bot.id, clipboardText)
											.then(() => {
												setClipboardSaved(true);
												if (clipboardSavedTimerRef.current !== null) {
													window.clearTimeout(clipboardSavedTimerRef.current);
												}
												clipboardSavedTimerRef.current = window.setTimeout(
													() => setClipboardSaved(false),
													1500,
												);
											})
											.catch(err => setActionError(botErrorMessage(err)));
									}}
								>
									{clipboardSaved && <Check size={12} className="mr-1" />}
									{t("bots.write")}
								</Button>
							</div>
						</div>
					)}
				</div>
			)}

			{/* Terminal */}
			<div className="omp-bot-card p-3">
				<div className="flex items-center justify-between gap-2">
					<span className="inline-flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
						<Terminal size={13} />
						{t("bots.terminal")}
					</span>
					{terminalOutput && (
						<button
							type="button"
							aria-label={t("bots.clearOutput")}
							onClick={() => setTerminalOutput("")}
							className="text-(--omp-muted) hover:text-(--omp-text)"
						>
							<Trash2 size={12} />
						</button>
					)}
				</div>
				<div className="mt-2 flex items-center gap-1.5">
					<Input
						value={command}
						placeholder={isLocalMode ? t("bots.commandPlaceholderLocal") : t("bots.commandPlaceholder")}
						onChange={event => {
							setCommand(event.target.value);
							setHistoryIndex(-1);
						}}
						onKeyDown={event => {
							if (isImeKeyEvent(event.nativeEvent)) return;
							if (event.key === "Enter") {
								event.preventDefault();
								void handleRunCommand();
							} else if (event.key === "ArrowUp" && history.length > 0) {
								event.preventDefault();
								const nextIdx = Math.min(history.length - 1, historyIndex + 1);
								setHistoryIndex(nextIdx);
								setCommand(history[nextIdx] ?? "");
							} else if (event.key === "ArrowDown" && historyIndex >= 0) {
								event.preventDefault();
								if (historyIndex === 0) {
									setHistoryIndex(-1);
									setCommand("");
								} else {
									const nextIdx = historyIndex - 1;
									setHistoryIndex(nextIdx);
									setCommand(history[nextIdx] ?? "");
								}
							}
						}}
						className="font-mono text-omp-xs"
					/>
					<Button
						size="sm"
						variant="primary"
						disabled={!command.trim() || runningCmd}
						onClick={() => void handleRunCommand()}
					>
						{t("bots.run")}
					</Button>
				</div>
				{terminalOutput && (
					<pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--omp-border)] bg-[var(--omp-input-bg)] p-2 font-mono text-omp-xxs text-[var(--omp-text)]">
						{terminalOutput}
					</pre>
				)}
			</div>

			<ConfirmDialog
				open={takeoverConfirmOpen}
				onCancel={() => setTakeoverConfirmOpen(false)}
				onConfirm={() => void handleConfirmTakeover()}
				title={t("bots.takeoverConfirmTitle")}
				message={isLocalMode ? t("bots.takeoverConfirmLocal") : t("bots.takeoverConfirmRemote")}
				confirmLabel={t("bots.takeover")}
				cancelLabel={t("common.cancel")}
			/>

			<ConfirmDialog
				open={recreateConfirm.open}
				onCancel={() => setRecreateConfirm({ open: false, pull: false })}
				onConfirm={() => {
					const pull = recreateConfirm.pull;
					setRecreateConfirm({ open: false, pull: false });
					void handleContainerAction("recreate", pull);
				}}
				title={t("bots.container.recreateTitle")}
				message={t("bots.container.recreateConfirm")}
				confirmLabel={recreateConfirm.pull ? t("bots.container.upgrade") : t("bots.container.recreate")}
				cancelLabel={t("common.cancel")}
			/>

			<Modal
				open={vncExpanded}
				onClose={() => setVncExpanded(false)}
				title={t("bots.desktopTitle", { name: bot.name })}
				size="full"
			>
				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-panel-bg) px-3 py-1.5 text-omp-xs">
						<div className="flex items-center gap-2 text-(--omp-muted)">
							<Eye size={13} />
							<span>{computer?.takeover ? t("bots.mode.interactive") : t("bots.mode.watchOnly")}</span>
							{takeoverElapsedLabel && (
								<span className="inline-flex items-center gap-1 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2 py-0.5 font-mono tabular-nums text-omp-xxs font-medium text-(--omp-warning)">
									<Hand size={10} />
									{t("bots.computer.takeoverElapsed", { time: takeoverElapsedLabel })}
								</span>
							)}
						</div>
						<div className="flex items-center gap-1.5">
							{computer?.takeover ? (
								<Button size="sm" variant="secondary" onClick={() => void handleRelease()}>
									<Play size={12} className="mr-1" />
									{t("bots.release")}
								</Button>
							) : (
								<Button size="sm" variant="primary" onClick={() => setTakeoverConfirmOpen(true)}>
									<Hand size={12} className="mr-1" />
									{t("bots.takeover")}
								</Button>
							)}
						</div>
					</div>
					{vncUrl && (
						<iframe
							className={cx(
								"h-[70vh] w-full rounded-lg border border-(--omp-border) bg-black",
								!computer?.takeover && "pointer-events-none",
							)}
							src={vncUrl}
							title={t("bots.desktopTitle", { name: bot.name })}
						/>
					)}
				</div>
			</Modal>
		</div>
	);
}
