import {
	Activity,
	AlertTriangle,
	ArrowUpCircle,
	Camera,
	Check,
	ChevronDown,
	ChevronRight,
	Clipboard,
	Container,
	Copy,
	Download,
	Eye,
	EyeOff,
	FilePlus,
	FileText,
	Folder,
	FolderOpen,
	FolderPlus,
	FolderUp,
	Hand,
	Maximize2,
	Pencil,
	Play,
	RefreshCw,
	RotateCw,
	Square,
	Terminal,
	Trash2,
	Upload,
	X,
} from "lucide-react";
import { type DragEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotFileEntry, BotProfile } from "../../../shared/bot-protocol";
import { hasAnsi, OutputText, parseAnsi } from "../../lib/ansi";
import { copyText, cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useNowTick } from "../../lib/now-tick";
import { useBotHostStore } from "../../stores/bot-host";
import { Button, ConfirmDialog, Input, Modal, Spinner, TextArea } from "../common";
import { ZoomableImage } from "../common/ImageViewer";
import { formatAttachmentSize } from "./BotAttachments";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { BotTerminalPane } from "./BotTerminalPane";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotComputerPanelProps {
	bot: BotProfile;
	onOpenSettings: () => void;
	onDirtyChange?: (dirty: boolean) => void;
}

const MAX_EDITABLE_FILE_BYTES = 512 * 1024;
const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;
const MAX_WORKSPACE_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_TERMINAL_OUTPUT_CHARS = 128 * 1024;
const BINARY_FILE_EXT_RE =
	/\.(?:png|jpe?g|gif|webp|bmp|ico|avif|heic|mp4|mov|webm|mkv|avi|mp3|wav|ogg|flac|pdf|zip|tar|gz|bz2|xz|7z|rar|dmg|exe|dll|so|dylib|wasm|sqlite|sqlite3|db|bin|dat|woff2?|ttf|otf|eot|class|jar|pyc|o|a)$/i;
const IMAGE_FILE_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif)$/i;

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

/** Leaf 1Hz badge so takeover timer ticks never re-render the file editor/VNC tree (#25, #29). */
const TakeoverElapsedBadge = memo(function TakeoverElapsedBadge({
	startedAt,
	iconSize = 11,
}: {
	startedAt: number;
	iconSize?: number;
}) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const now = useNowTick(workspaceActive);
	return (
		<span className="inline-flex items-center gap-1 rounded-full border border-(--omp-warning)/35 bg-(--omp-warning-dim) px-2 py-0.5 font-mono tabular-nums text-omp-xxs font-medium text-(--omp-warning)">
			<Hand size={iconSize} />
			{t("bots.computer.takeoverElapsed", { time: formatElapsedTime(now - startedAt) })}
		</span>
	);
});

export function BotComputerPanel({ bot, onOpenSettings, onDirtyChange }: BotComputerPanelProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(s => s.hostMode);
	const hostBackend = useBotHostStore(s => s.hostBackend);
	const hostCapabilities = useBotHostStore(s => s.hostCapabilities);
	const connected = useBotHostStore(s => s.connected);
	const connectionState = useBotHostStore(s => s.connectionState);
	const connectionBaseUrl = useBotHostStore(s => s.connection?.baseUrl ?? "");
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
	const deleteFile = useBotHostStore(s => s.deleteFile);
	const mkdir = useBotHostStore(s => s.mkdir);
	const renameFile = useBotHostStore(s => s.renameFile);
	const downloadFile = useBotHostStore(s => s.downloadFile);
	const runTerminal = useBotHostStore(s => s.runTerminal);

	const [vncTicket, setVncTicket] = useState<{ url: string; expanded: boolean; takeover: boolean } | null>(null);
	const [vncLoading, setVncLoading] = useState(false);
	const [vncExpanded, setVncExpanded] = useState(false);
	const [vncRetrySeq, setVncRetrySeq] = useState(0);
	const [takeoverConfirmOpen, setTakeoverConfirmOpen] = useState(false);
	const [takeoverBusy, setTakeoverBusy] = useState(false);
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
	const [selectedFileSize, setSelectedFileSize] = useState<number | null>(null);
	const [fileContent, setFileContent] = useState("");
	const [fileUneditableReason, setFileUneditableReason] = useState<"binary" | "large" | null>(null);
	const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
	const imagePreviewUrlRef = useRef<string | null>(null);
	const [fileDirty, setFileDirty] = useState(false);
	const [fileReading, setFileReading] = useState(false);
	const [fileSaving, setFileSaving] = useState(false);
	const [uploadingFile, setUploadingFile] = useState(false);
	const [fileError, setFileError] = useState<string | null>(null);
	const [imagePreviewStatus, setImagePreviewStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
	const [pendingSwitchAction, setPendingSwitchAction] = useState<(() => void) | null>(null);
	const onDirtyChangeRef = useRef(onDirtyChange);
	onDirtyChangeRef.current = onDirtyChange;
	const mountedRef = useRef(true);
	const activeScope = `${bot.id}:${hostMode}:${connectionBaseUrl}`;
	const scopeSeqRef = useRef(0);
	const prevScopeRef = useRef(activeScope);
	const fileDirtyRef = useRef(fileDirty);
	fileDirtyRef.current = fileDirty;
	const selectedFileRef = useRef(selectedFile);
	selectedFileRef.current = selectedFile;
	const openFileSeqRef = useRef(0);
	const refreshDirSeqRef = useRef(0);
	const fileEditVersionRef = useRef(0);
	const containerBusyRef = useRef(false);
	const statsLoadingRef = useRef(false);
	const takeoverBusyRef = useRef(false);
	const savingFileRef = useRef(false);
	const uploadingFileRef = useRef(false);
	const downloadingFileRef = useRef(false);
	const clipboardBusyRef = useRef(false);
	const clipboardSeqRef = useRef(0);
	const runningCmdRef = useRef(false);
	const terminalDraftRef = useRef("");
	const uploadInputRef = useRef<HTMLInputElement>(null);

	const [clipboardOpen, setClipboardOpen] = useState(false);
	const [modalClipboardOpen, setModalClipboardOpen] = useState(false);
	const [screenshotBusy, setScreenshotBusy] = useState(false);
	const [screenshotNotice, setScreenshotNotice] = useState<string | null>(null);
	const screenshotBusyRef = useRef(false);
	const screenshotNoticeTimerRef = useRef<number | null>(null);
	const [showHiddenFiles, setShowHiddenFiles] = useState(false);
	const [filesDragActive, setFilesDragActive] = useState(false);
	const filesDragDepthRef = useRef(0);
	const [createKind, setCreateKind] = useState<"file" | "folder" | null>(null);
	const [createName, setCreateName] = useState("");
	const [creatingEntry, setCreatingEntry] = useState(false);
	const [renamingEntryPath, setRenamingEntryPath] = useState<string | null>(null);
	const [renameEntryDraft, setRenameEntryDraft] = useState("");
	const [renamingBusy, setRenamingBusy] = useState(false);
	const [deleteEntryTarget, setDeleteEntryTarget] = useState<BotFileEntry | null>(null);
	const [deletingEntry, setDeletingEntry] = useState(false);
	const [copiedFilePath, setCopiedFilePath] = useState<string | null>(null);
	const copiedFilePathTimerRef = useRef<number | null>(null);
	const [ptyOpen, setPtyOpen] = useState(false);
	const [clipboardText, setClipboardText] = useState("");
	const [clipboardBusy, setClipboardBusy] = useState(false);
	const [clipboardSaved, setClipboardSaved] = useState(false);
	const clipboardSavedTimerRef = useRef<number | null>(null);
	const [terminalCopied, setTerminalCopied] = useState(false);
	const terminalCopiedTimerRef = useRef<number | null>(null);
	const [remoteAdvancedOpen, setRemoteAdvancedOpen] = useState(false);
	const [containerDetailsOpen, setContainerDetailsOpen] = useState(false);

	useEffect(() => {
		onDirtyChangeRef.current?.(fileDirty);
	}, [fileDirty]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			onDirtyChangeRef.current?.(false);
			openFileSeqRef.current += 1;
			refreshDirSeqRef.current += 1;
			clipboardSeqRef.current += 1;
			if (clipboardSavedTimerRef.current !== null) window.clearTimeout(clipboardSavedTimerRef.current);
			if (terminalCopiedTimerRef.current !== null) window.clearTimeout(terminalCopiedTimerRef.current);
			if (screenshotNoticeTimerRef.current !== null) window.clearTimeout(screenshotNoticeTimerRef.current);
			if (copiedFilePathTimerRef.current !== null) window.clearTimeout(copiedFilePathTimerRef.current);
			if (imagePreviewUrlRef.current) {
				URL.revokeObjectURL(imagePreviewUrlRef.current);
				imagePreviewUrlRef.current = null;
			}
		};
	}, []);

	const replaceImagePreviewUrl = useCallback((nextUrl: string | null) => {
		if (imagePreviewUrlRef.current) {
			URL.revokeObjectURL(imagePreviewUrlRef.current);
		}
		imagePreviewUrlRef.current = nextUrl;
		setImagePreviewUrl(nextUrl);
	}, []);

	const [command, setCommand] = useState("");
	const [history, setHistory] = useState<string[]>([]);
	const [historyIndex, setHistoryIndex] = useState(-1);
	const [terminalOutput, setTerminalOutput] = useState("");
	const [runningCmd, setRunningCmd] = useState(false);

	// Reset bot-scoped local state if the component is reused across bot/host switches without remounting.
	useEffect(() => {
		if (prevScopeRef.current === activeScope) return;
		prevScopeRef.current = activeScope;
		scopeSeqRef.current += 1;
		openFileSeqRef.current += 1;
		refreshDirSeqRef.current += 1;
		clipboardSeqRef.current += 1;
		fileEditVersionRef.current += 1;
		containerBusyRef.current = false;
		statsLoadingRef.current = false;
		takeoverBusyRef.current = false;
		savingFileRef.current = false;
		uploadingFileRef.current = false;
		downloadingFileRef.current = false;
		clipboardBusyRef.current = false;
		screenshotBusyRef.current = false;
		filesDragDepthRef.current = 0;
		runningCmdRef.current = false;
		terminalDraftRef.current = "";
		replaceImagePreviewUrl(null);
		setVncTicket(null);
		setVncLoading(false);
		setVncExpanded(false);
		setModalClipboardOpen(false);
		setScreenshotBusy(false);
		setScreenshotNotice(null);
		setFilesDragActive(false);
		setVncError(null);
		setTakeoverConfirmOpen(false);
		setTakeoverBusy(false);
		setActionError(null);
		setContainerBusy(false);
		setStatsLoading(false);
		setRecreateConfirm({ open: false, pull: false });
		setCurrentDir(".");
		setSelectedFile("");
		setSelectedFileSize(null);
		setFileContent("");
		setFileUneditableReason(null);
		setFileDirty(false);
		setFileReading(false);
		setFileSaving(false);
		setUploadingFile(false);
		setFileError(null);
		setImagePreviewStatus("idle");
		setPendingSwitchAction(null);
		setClipboardText("");
		setClipboardBusy(false);
		setClipboardSaved(false);
		setTerminalCopied(false);
		setCommand("");
		setHistory([]);
		setHistoryIndex(-1);
		setTerminalOutput("");
		setRunningCmd(false);
		setCreateKind(null);
		setCreateName("");
		setCreatingEntry(false);
		setRenamingEntryPath(null);
		setRenameEntryDraft("");
		setRenamingBusy(false);
		setDeleteEntryTarget(null);
		setDeletingEntry(false);
		setCopiedFilePath(null);
		setPtyOpen(false);
	}, [activeScope, replaceImagePreviewUrl]);

	const isLocalMode = hostMode === "local";
	const isNativeRemote =
		hostMode === "remote" && (hostBackend === "native" || hostCapabilities.includes("native-host"));
	const isRemoteDisconnected = !isLocalMode && !connected && connectionState !== "connected";
	const effectiveProfile = computer?.profile ?? bot.containerProfile ?? "desktop";
	const isHeadless = !isLocalMode && !isNativeRemote && effectiveProfile === "headless";
	const showClipboard = !isLocalMode && !isHeadless;
	const rawEntries: BotFileEntry[] = useMemo(() => filesByDir?.[currentDir] ?? [], [filesByDir, currentDir]);
	// Hide dotfiles by default for an uncluttered everyday workspace view; users can toggle them on demand.
	const entries: BotFileEntry[] = useMemo(
		() => (showHiddenFiles ? rawEntries : rawEntries.filter(entry => !entry.name.startsWith("."))),
		[rawEntries, showHiddenFiles],
	);
	const effectiveWorkDir = bot.workDir || computer?.workDir || null;

	const refreshDir = useCallback(
		async (dir: string) => {
			const reqSeq = ++refreshDirSeqRef.current;
			const reqScopeSeq = scopeSeqRef.current;
			setFileError(null);
			try {
				await listFiles(bot.id, dir);
			} catch (err) {
				if (!mountedRef.current || reqSeq !== refreshDirSeqRef.current || scopeSeqRef.current !== reqScopeSeq) {
					return;
				}
				setFileError(err instanceof Error ? err.message : String(err));
			}
		},
		[bot.id, listFiles],
	);

	useEffect(() => {
		if (isRemoteDisconnected) return;
		void refreshDir(currentDir);
	}, [currentDir, isRemoteDisconnected, refreshDir]);

	const computerState = computer?.state;
	const computerTakeover = Boolean(computer?.takeover);
	const takeoverStartedAt = computer?.takeoverStartedAt ?? null;
	const [localTakeoverStart, setLocalTakeoverStart] = useState<number | null>(null);

	useEffect(() => {
		if (!computerTakeover) {
			setLocalTakeoverStart(null);
			return;
		}
		setLocalTakeoverStart(prev => takeoverStartedAt ?? prev ?? Date.now());
	}, [computerTakeover, takeoverStartedAt]);

	const effectiveTakeoverStart = computerTakeover ? (takeoverStartedAt ?? localTakeoverStart) : null;

	const loadStats = useCallback(async () => {
		if (isLocalMode || isNativeRemote || isRemoteDisconnected || statsLoadingRef.current) return;
		const reqScopeSeq = scopeSeqRef.current;
		statsLoadingRef.current = true;
		setStatsLoading(true);
		try {
			await refreshContainerStats(bot.id);
		} catch {
			// non-fatal telemetry refresh failure
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				statsLoadingRef.current = false;
				if (mountedRef.current) setStatsLoading(false);
			}
		}
	}, [bot.id, isLocalMode, isNativeRemote, isRemoteDisconnected, refreshContainerStats]);

	useEffect(() => {
		if (isLocalMode || isNativeRemote || isRemoteDisconnected || computerState !== "running") return;
		void loadStats();
	}, [isLocalMode, isNativeRemote, isRemoteDisconnected, computerState, loadStats]);

	useEffect(() => {
		if (vncExpanded && (isLocalMode || isNativeRemote || isHeadless)) {
			setVncExpanded(false);
		}
	}, [vncExpanded, isLocalMode, isNativeRemote, isHeadless]);

	useEffect(() => {
		if (takeoverConfirmOpen && (isLocalMode || isNativeRemote || isHeadless || computerState !== "running")) {
			setTakeoverConfirmOpen(false);
		}
	}, [takeoverConfirmOpen, isLocalMode, isNativeRemote, isHeadless, computerState]);

	useEffect(() => {
		if (recreateConfirm.open && (isLocalMode || isNativeRemote)) {
			setRecreateConfirm({ open: false, pull: false });
		}
	}, [recreateConfirm.open, isLocalMode, isNativeRemote]);

	useEffect(() => {
		const retryToken = vncRetrySeq;
		setVncTicket(null);
		if (
			retryToken < 0 ||
			!workspaceActive ||
			isLocalMode ||
			isNativeRemote ||
			isHeadless ||
			isRemoteDisconnected ||
			computerState !== "running"
		) {
			setVncLoading(false);
			setVncError(null);
			return;
		}
		let cancelled = false;
		setVncLoading(true);
		setVncError(null);
		const targetExpanded = vncExpanded;
		const targetTakeover = computerTakeover;
		const loader = targetTakeover ? createVncUrl(bot.id) : createWatchVncUrl(bot.id);
		void loader
			.then(url => {
				if (!cancelled) {
					setVncTicket({ url, expanded: targetExpanded, takeover: targetTakeover });
				}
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
	}, [
		bot.id,
		workspaceActive,
		isLocalMode,
		isNativeRemote,
		isHeadless,
		isRemoteDisconnected,
		computerState,
		computerTakeover,
		vncExpanded,
		vncRetrySeq,
		createVncUrl,
		createWatchVncUrl,
	]);

	const inlineVncUrl =
		!vncExpanded && !vncLoading && vncTicket && !vncTicket.expanded && vncTicket.takeover === computerTakeover
			? vncTicket.url
			: null;
	const modalVncUrl =
		vncExpanded && !vncLoading && vncTicket?.expanded && vncTicket.takeover === computerTakeover
			? vncTicket.url
			: null;

	const handleContainerAction = async (action: "start" | "stop" | "restart" | "recreate", pull = false) => {
		if (containerBusyRef.current || isRemoteDisconnected) return;
		const reqScopeSeq = scopeSeqRef.current;
		containerBusyRef.current = true;
		setContainerBusy(true);
		setActionError(null);
		try {
			if (action === "start") await startComputer(bot.id);
			else if (action === "stop") await stopComputer(bot.id);
			else if (action === "restart") await restartComputer(bot.id);
			else await recreateComputer(bot.id, { pull });
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			if (action === "restart" || action === "recreate") {
				setVncRetrySeq(seq => seq + 1);
			}
			if (action !== "stop") {
				await loadStats();
			}
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setActionError(botErrorMessage(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				containerBusyRef.current = false;
				if (mountedRef.current) setContainerBusy(false);
			}
		}
	};

	const handleConfirmTakeover = async () => {
		if (takeoverBusyRef.current || isRemoteDisconnected) return;
		const reqScopeSeq = scopeSeqRef.current;
		takeoverBusyRef.current = true;
		setTakeoverBusy(true);
		setTakeoverConfirmOpen(false);
		setActionError(null);
		try {
			await takeover(bot.id, { preserveActiveRun: !isLocalMode });
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setActionError(botErrorMessage(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				takeoverBusyRef.current = false;
				if (mountedRef.current) setTakeoverBusy(false);
			}
		}
	};

	const handleRelease = async () => {
		if (takeoverBusyRef.current || isRemoteDisconnected) return;
		const reqScopeSeq = scopeSeqRef.current;
		takeoverBusyRef.current = true;
		setTakeoverBusy(true);
		setActionError(null);
		try {
			await release(bot.id);
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setActionError(botErrorMessage(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				takeoverBusyRef.current = false;
				if (mountedRef.current) setTakeoverBusy(false);
			}
		}
	};

	const openEntryNow = async (entry: BotFileEntry) => {
		if (entry.kind === "dir") {
			setCurrentDir(entry.path);
			return;
		}
		const reqSeq = ++openFileSeqRef.current;
		const reqScopeSeq = scopeSeqRef.current;
		fileEditVersionRef.current += 1;
		setSelectedFile(entry.path);
		setSelectedFileSize(typeof entry.size === "number" ? entry.size : null);
		setFileDirty(false);
		setFileError(null);
		replaceImagePreviewUrl(null);
		setImagePreviewStatus("idle");
		if (BINARY_FILE_EXT_RE.test(entry.name)) {
			setFileContent("");
			setFileUneditableReason("binary");
			setFileReading(false);
			const withinCap = typeof entry.size !== "number" || entry.size <= MAX_IMAGE_PREVIEW_BYTES;
			if (IMAGE_FILE_EXT_RE.test(entry.name) && withinCap && typeof downloadFile === "function") {
				setImagePreviewStatus("loading");
				void downloadFile(bot.id, entry.path)
					.then(blob => {
						if (!mountedRef.current || reqSeq !== openFileSeqRef.current || scopeSeqRef.current !== reqScopeSeq) {
							return;
						}
						if (blob && blob.size > 0 && typeof URL.createObjectURL === "function") {
							replaceImagePreviewUrl(URL.createObjectURL(blob));
							setImagePreviewStatus("ready");
						} else {
							setImagePreviewStatus("idle");
						}
					})
					.catch(() => {
						if (mountedRef.current && reqSeq === openFileSeqRef.current && scopeSeqRef.current === reqScopeSeq) {
							setImagePreviewStatus("error");
						}
					});
			}
			return;
		}
		if (typeof entry.size === "number" && entry.size > MAX_EDITABLE_FILE_BYTES) {
			setFileContent("");
			setFileUneditableReason("large");
			setFileReading(false);
			return;
		}
		setFileUneditableReason(null);
		setFileContent("");
		setFileReading(true);
		try {
			const content = await readFile(bot.id, entry.path);
			if (!mountedRef.current || reqSeq !== openFileSeqRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			if (content.includes("\0")) {
				setFileContent("");
				setFileUneditableReason("binary");
				setFileDirty(false);
				return;
			}
			if (content.length > MAX_EDITABLE_FILE_BYTES) {
				setFileContent("");
				setFileUneditableReason("large");
				setFileDirty(false);
				return;
			}
			setFileContent(content);
			setFileUneditableReason(null);
			setFileDirty(false);
		} catch (err) {
			if (!mountedRef.current || reqSeq !== openFileSeqRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			setFileError(err instanceof Error ? err.message : String(err));
		} finally {
			if (mountedRef.current && reqSeq === openFileSeqRef.current && scopeSeqRef.current === reqScopeSeq) {
				setFileReading(false);
			}
		}
	};

	const clearSelectedFile = () => {
		openFileSeqRef.current += 1;
		fileEditVersionRef.current += 1;
		setSelectedFile("");
		setSelectedFileSize(null);
		setFileContent("");
		setFileUneditableReason(null);
		setFileDirty(false);
		setFileReading(false);
		replaceImagePreviewUrl(null);
		setImagePreviewStatus("idle");
	};

	const handleOpenEntry = (entry: BotFileEntry) => {
		if (entry.kind !== "dir" && entry.path === selectedFile) return;
		if (entry.kind === "dir") {
			handleNavigateDir(entry.path);
			return;
		}
		if (fileDirty) {
			setPendingSwitchAction(() => () => {
				void openEntryNow(entry);
			});
			return;
		}
		void openEntryNow(entry);
	};

	const handleNavigateDir = (dir: string) => {
		if (dir === currentDir) return;
		if (fileDirty) {
			setPendingSwitchAction(() => () => {
				clearSelectedFile();
				setCurrentDir(dir);
			});
			return;
		}
		setCurrentDir(dir);
	};

	const handleSaveFile = async () => {
		if (!selectedFile || fileUneditableReason || fileReading || savingFileRef.current || isRemoteDisconnected) return;
		const reqScopeSeq = scopeSeqRef.current;
		const targetFile = selectedFile;
		const targetContent = fileContent;
		const saveEditVersion = fileEditVersionRef.current;
		savingFileRef.current = true;
		setFileSaving(true);
		setFileError(null);
		try {
			await writeFile(bot.id, targetFile, targetContent);
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			// Only clear dirty state if no new edits were typed into this file while the save was in flight.
			if (selectedFileRef.current === targetFile && fileEditVersionRef.current === saveEditVersion) {
				setFileDirty(false);
			}
			await refreshDir(currentDir);
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setFileError(err instanceof Error ? err.message : String(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				savingFileRef.current = false;
				if (mountedRef.current) setFileSaving(false);
			}
		}
	};

	const handleDownload = async () => {
		if (!selectedFile || downloadingFileRef.current || isRemoteDisconnected) return;
		const reqScopeSeq = scopeSeqRef.current;
		const targetFile = selectedFile;
		downloadingFileRef.current = true;
		setFileError(null);
		try {
			const blob = await downloadFile(bot.id, targetFile);
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			if (typeof URL.createObjectURL !== "function") {
				throw new Error("File download is unavailable in this environment.");
			}
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = targetFile.split("/").pop() || "file.txt";
			a.click();
			window.setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setFileError(botErrorMessage(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				downloadingFileRef.current = false;
			}
		}
	};

	const uploadFilesNow = async (files: Array<{ file: File; targetPath: string }>) => {
		if (files.length === 0 || uploadingFileRef.current || isRemoteDisconnected) return;
		const reqScopeSeq = scopeSeqRef.current;
		const oversizedNames: string[] = [];
		const validItems: Array<{ file: File; targetPath: string }> = [];
		for (const item of files) {
			if (item.file.size > MAX_WORKSPACE_UPLOAD_BYTES) {
				oversizedNames.push(item.file.name);
			} else {
				validItems.push(item);
			}
		}
		if (oversizedNames.length > 0) {
			setFileError(
				t("bots.files.uploadTooLarge", {
					max: formatAttachmentSize(MAX_WORKSPACE_UPLOAD_BYTES),
					names: oversizedNames.join(", "),
				}),
			);
			if (validItems.length === 0) return;
		} else {
			setFileError(null);
		}
		uploadingFileRef.current = true;
		setUploadingFile(true);
		try {
			let lastUploadedText: { targetPath: string; size: number; content: string } | null = null;
			let selectedReopenItem: { file: File; targetPath: string } | null = null;
			for (const { file, targetPath } of validItems) {
				const buf = await file.arrayBuffer();
				const bytes = new Uint8Array(buf);
				await writeFile(bot.id, targetPath, bytes);
				if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
				const isTextLike =
					(file.type.startsWith("text/") ||
						file.type === "application/json" ||
						/\.(?:txt|md|json|ya?ml|toml|jsx?|tsx?|mjs|cjs|py|rb|go|rs|sh|zsh|bash|css|html|xml|svg|csv|log|ini|conf|env)$/i.test(
							file.name,
						)) &&
					file.size <= MAX_EDITABLE_FILE_BYTES &&
					!bytes.includes(0);
				if (isTextLike && (!fileDirtyRef.current || targetPath === selectedFileRef.current)) {
					lastUploadedText = {
						targetPath,
						size: file.size,
						content: new TextDecoder("utf-8").decode(bytes),
					};
				} else if (targetPath === selectedFileRef.current) {
					selectedReopenItem = { file, targetPath };
				}
			}
			if (lastUploadedText) {
				openFileSeqRef.current += 1;
				fileEditVersionRef.current += 1;
				replaceImagePreviewUrl(null);
				setImagePreviewStatus("idle");
				setFileReading(false);
				setSelectedFile(lastUploadedText.targetPath);
				setSelectedFileSize(lastUploadedText.size);
				setFileUneditableReason(null);
				setFileContent(lastUploadedText.content);
				setFileDirty(false);
			} else if (selectedReopenItem) {
				await openEntryNow({
					name: selectedReopenItem.file.name,
					path: selectedReopenItem.targetPath,
					kind: "file",
					size: selectedReopenItem.file.size,
					updatedAt: Date.now(),
				});
			}
			await refreshDir(currentDir);
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setFileError(botErrorMessage(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				uploadingFileRef.current = false;
				if (mountedRef.current) setUploadingFile(false);
			}
		}
	};

	const handleUploadFiles = (fileList: FileList | File[]) => {
		const rawFiles = Array.from(fileList);
		if (rawFiles.length === 0) return;
		const baseDir = currentDir.replace(/\/+$/, "") || ".";
		const items = rawFiles.map(file => ({
			file,
			targetPath: baseDir === "." ? file.name : `${baseDir}/${file.name}`,
		}));
		if (fileDirty && items.some(item => item.targetPath === selectedFile)) {
			setPendingSwitchAction(() => () => {
				void uploadFilesNow(items);
			});
			return;
		}
		void uploadFilesNow(items);
	};

	const handleFilesDragEnter = (event: DragEvent<HTMLDivElement>) => {
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		filesDragDepthRef.current += 1;
		setFilesDragActive(true);
	};

	const handleFilesDragOver = (event: DragEvent<HTMLDivElement>) => {
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		event.dataTransfer.dropEffect = "copy";
	};

	const handleFilesDragLeave = (event: DragEvent<HTMLDivElement>) => {
		if (!event.dataTransfer?.types?.includes("Files")) return;
		event.preventDefault();
		filesDragDepthRef.current = Math.max(0, filesDragDepthRef.current - 1);
		if (filesDragDepthRef.current === 0) setFilesDragActive(false);
	};

	const handleFilesDrop = (event: DragEvent<HTMLDivElement>) => {
		const hadDrag = filesDragDepthRef.current > 0 || filesDragActive;
		filesDragDepthRef.current = 0;
		if (filesDragActive) setFilesDragActive(false);
		if (!event.dataTransfer?.files || event.dataTransfer.files.length === 0) {
			if (hadDrag) event.preventDefault();
			return;
		}
		event.preventDefault();
		handleUploadFiles(event.dataTransfer.files);
	};

	const handleCaptureVncScreenshot = async () => {
		if (screenshotBusyRef.current || isRemoteDisconnected || computerState !== "running") return;
		const reqScopeSeq = scopeSeqRef.current;
		screenshotBusyRef.current = true;
		setScreenshotBusy(true);
		setActionError(null);
		const now = new Date();
		const pad = (n: number) => String(n).padStart(2, "0");
		const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
		const fileName = `screenshot-${stamp}.png`;
		try {
			const res = await runTerminal(bot.id, `DISPLAY=:99 scrot -z -o ${JSON.stringify(fileName)}`);
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			if (res.exitCode !== 0) {
				throw new Error(res.stderr.trim() || res.stdout.trim() || t("bots.error.generic"));
			}
			void refreshDir(currentDir);
			if (typeof downloadFile === "function" && typeof URL.createObjectURL === "function") {
				try {
					const blob = await downloadFile(bot.id, fileName);
					if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
						const url = URL.createObjectURL(blob);
						const a = document.createElement("a");
						a.href = url;
						a.download = fileName;
						a.click();
						window.setTimeout(() => URL.revokeObjectURL(url), 1000);
					}
				} catch {
					// File was still saved in the workspace even if direct browser download fails.
				}
			}
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setScreenshotNotice(t("bots.computer.screenshotSaved", { path: fileName }));
				if (screenshotNoticeTimerRef.current !== null) window.clearTimeout(screenshotNoticeTimerRef.current);
				screenshotNoticeTimerRef.current = window.setTimeout(() => {
					if (mountedRef.current) setScreenshotNotice(null);
				}, 3000);
			}
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setActionError(botErrorMessage(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				screenshotBusyRef.current = false;
				if (mountedRef.current) setScreenshotBusy(false);
			}
		}
	};

	const handleRunCommand = async () => {
		const trimmed = command.trim();
		if (!trimmed || runningCmdRef.current || isRemoteDisconnected) return;
		const reqScopeSeq = scopeSeqRef.current;
		runningCmdRef.current = true;
		terminalDraftRef.current = "";
		setCommand("");
		setHistory(prev => (prev[0] === trimmed ? prev : [trimmed, ...prev.slice(0, 29)]));
		setHistoryIndex(-1);
		setRunningCmd(true);
		try {
			const res = await runTerminal(bot.id, trimmed);
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			const nextChunk = [
				`$ ${trimmed}`,
				res.stdout.trimEnd(),
				res.stderr ? `[stderr] ${res.stderr.trimEnd()}` : "",
				res.exitCode !== 0 ? `[exit ${res.exitCode}]` : "",
			]
				.filter(Boolean)
				.join("\n");
			setTerminalOutput(prev => {
				const combined = prev ? `${prev}\n\n${nextChunk}` : nextChunk;
				return combined.length > MAX_TERMINAL_OUTPUT_CHARS ? combined.slice(-MAX_TERMINAL_OUTPUT_CHARS) : combined;
			});
		} catch (err) {
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			setTerminalOutput(prev => {
				const combined = `${prev ? `${prev}\n\n` : ""}$ ${trimmed}\n[error] ${err instanceof Error ? err.message : String(err)}`;
				return combined.length > MAX_TERMINAL_OUTPUT_CHARS ? combined.slice(-MAX_TERMINAL_OUTPUT_CHARS) : combined;
			});
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				runningCmdRef.current = false;
				if (mountedRef.current) setRunningCmd(false);
			}
		}
	};

	const handleReadClipboard = async () => {
		if (clipboardBusyRef.current || isRemoteDisconnected) return;
		const reqSeq = ++clipboardSeqRef.current;
		const reqScopeSeq = scopeSeqRef.current;
		clipboardBusyRef.current = true;
		setClipboardBusy(true);
		setActionError(null);
		try {
			const text = await readClipboard(bot.id);
			if (!mountedRef.current || reqSeq !== clipboardSeqRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			setClipboardText(text);
			setClipboardSaved(false);
		} catch (err) {
			if (mountedRef.current && reqSeq === clipboardSeqRef.current && scopeSeqRef.current === reqScopeSeq) {
				setActionError(botErrorMessage(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				clipboardBusyRef.current = false;
				if (mountedRef.current) setClipboardBusy(false);
			}
		}
	};

	const handleWriteClipboard = async () => {
		if (clipboardBusyRef.current || isRemoteDisconnected) return;
		const reqSeq = ++clipboardSeqRef.current;
		const reqScopeSeq = scopeSeqRef.current;
		const textToWrite = clipboardText;
		clipboardBusyRef.current = true;
		setClipboardBusy(true);
		setActionError(null);
		try {
			await writeClipboard(bot.id, textToWrite);
			if (!mountedRef.current || reqSeq !== clipboardSeqRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			setClipboardSaved(true);
			if (clipboardSavedTimerRef.current !== null) {
				window.clearTimeout(clipboardSavedTimerRef.current);
			}
			clipboardSavedTimerRef.current = window.setTimeout(() => {
				if (mountedRef.current) setClipboardSaved(false);
			}, 1500);
		} catch (err) {
			if (mountedRef.current && reqSeq === clipboardSeqRef.current && scopeSeqRef.current === reqScopeSeq) {
				setActionError(botErrorMessage(err));
			}
		} finally {
			if (scopeSeqRef.current === reqScopeSeq) {
				clipboardBusyRef.current = false;
				if (mountedRef.current) setClipboardBusy(false);
			}
		}
	};

	const handleCopyTerminalOutput = async () => {
		if (!terminalOutput) return;
		if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") return;
		const plainOutput = hasAnsi(terminalOutput)
			? parseAnsi(terminalOutput)
					.map(seg => seg.text)
					.join("")
			: terminalOutput;
		try {
			await navigator.clipboard.writeText(plainOutput);
			if (!mountedRef.current) return;
			setTerminalCopied(true);
			if (terminalCopiedTimerRef.current !== null) {
				window.clearTimeout(terminalCopiedTimerRef.current);
			}
			terminalCopiedTimerRef.current = window.setTimeout(() => {
				if (mountedRef.current) setTerminalCopied(false);
			}, 1500);
		} catch (err) {
			if (mountedRef.current) setActionError(botErrorMessage(err));
		}
	};

	const normalizedCurrentDir = currentDir.replace(/\/+$/, "") || ".";
	const parentDir =
		normalizedCurrentDir === "."
			? null
			: normalizedCurrentDir.includes("/")
				? normalizedCurrentDir.slice(0, normalizedCurrentDir.lastIndexOf("/")) || "."
				: ".";
	const dirBreadcrumbs = useMemo(() => {
		if (normalizedCurrentDir === ".") return [];
		const hasLeadingSlash = normalizedCurrentDir.startsWith("/");
		const parts = normalizedCurrentDir.split("/").filter(Boolean);
		return parts.map((name, idx) => ({
			name,
			path: `${hasLeadingSlash ? "/" : ""}${parts.slice(0, idx + 1).join("/")}`,
		}));
	}, [normalizedCurrentDir]);

	const handleOpenLocalFolder = () => {
		const openPath = typeof window !== "undefined" ? window.omp?.system?.openPath : undefined;
		if (!effectiveWorkDir || typeof openPath !== "function") return;
		setActionError(null);
		void openPath(effectiveWorkDir)
			.then(res => {
				if (mountedRef.current && !res.ok && res.error) setActionError(res.error);
			})
			.catch(err => {
				if (mountedRef.current) setActionError(botErrorMessage(err));
			});
	};

	const joinWorkspacePath = (dir: string, name: string): string => {
		const cleanName = name.trim().replace(/^\/+/, "");
		const cleanDir = dir.replace(/\/+$/, "");
		if (!cleanDir || cleanDir === ".") return cleanName;
		return `${cleanDir}/${cleanName}`;
	};

	const handleCreateFileOrFolder = async () => {
		const trimmed = createName.trim();
		if (!createKind || !trimmed || creatingEntry || isRemoteDisconnected) return;
		const reqScopeSeq = scopeSeqRef.current;
		const targetPath = joinWorkspacePath(currentDir, trimmed);
		setCreatingEntry(true);
		setFileError(null);
		try {
			if (createKind === "folder") {
				await mkdir(bot.id, targetPath);
			} else {
				await writeFile(bot.id, targetPath, "");
			}
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			const createdKind = createKind;
			setCreateKind(null);
			setCreateName("");
			await refreshDir(currentDir);
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq && createdKind === "file") {
				const openCreatedFile = () => {
					setSelectedFile(targetPath);
					setSelectedFileSize(0);
					setFileContent("");
					setFileUneditableReason(null);
					setFileDirty(false);
					replaceImagePreviewUrl(null);
				};
				if (fileDirtyRef.current) {
					setPendingSwitchAction(() => openCreatedFile);
				} else {
					openCreatedFile();
				}
			}
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setFileError(botErrorMessage(err));
			}
		} finally {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) setCreatingEntry(false);
		}
	};

	const handleCommitRenameEntry = async (entry: BotFileEntry) => {
		const trimmed = renameEntryDraft.trim();
		if (!trimmed || trimmed === entry.name || renamingBusy || isRemoteDisconnected) {
			setRenamingEntryPath(null);
			return;
		}
		const reqScopeSeq = scopeSeqRef.current;
		const slashIdx = entry.path.lastIndexOf("/");
		const parentPrefix = slashIdx >= 0 ? entry.path.slice(0, slashIdx) : "";
		const nextPath = parentPrefix ? `${parentPrefix}/${trimmed}` : trimmed;
		setRenamingBusy(true);
		setFileError(null);
		try {
			await renameFile(bot.id, entry.path, nextPath);
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			if (selectedFileRef.current === entry.path) {
				setSelectedFile(nextPath);
			} else if (selectedFileRef.current.startsWith(`${entry.path}/`)) {
				setSelectedFile(`${nextPath}${selectedFileRef.current.slice(entry.path.length)}`);
			}
			setRenamingEntryPath(null);
			setRenameEntryDraft("");
			await refreshDir(currentDir);
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setFileError(botErrorMessage(err));
			}
		} finally {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) setRenamingBusy(false);
		}
	};

	const handleConfirmDeleteEntry = async () => {
		if (!deleteEntryTarget || deletingEntry || isRemoteDisconnected) return;
		const target = deleteEntryTarget;
		const reqScopeSeq = scopeSeqRef.current;
		setDeletingEntry(true);
		setFileError(null);
		try {
			await deleteFile(bot.id, target.path, { recursive: target.kind === "dir" });
			if (!mountedRef.current || scopeSeqRef.current !== reqScopeSeq) return;
			setDeleteEntryTarget(null);
			if (selectedFileRef.current === target.path || selectedFileRef.current.startsWith(`${target.path}/`)) {
				setSelectedFile("");
				setFileContent("");
				setFileDirty(false);
				setFileUneditableReason(null);
				replaceImagePreviewUrl(null);
			}
			await refreshDir(currentDir);
		} catch (err) {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) {
				setFileError(botErrorMessage(err));
			}
		} finally {
			if (mountedRef.current && scopeSeqRef.current === reqScopeSeq) setDeletingEntry(false);
		}
	};

	const handleCopyEntryPath = (entryPath: string) => {
		void copyText(entryPath).then(ok => {
			if (!ok || !mountedRef.current) return;
			setCopiedFilePath(entryPath);
			if (copiedFilePathTimerRef.current !== null) window.clearTimeout(copiedFilePathTimerRef.current);
			copiedFilePathTimerRef.current = window.setTimeout(() => {
				copiedFilePathTimerRef.current = null;
				if (mountedRef.current) setCopiedFilePath(null);
			}, 1400);
		});
	};

	const forcedContainerDetails = computer?.state !== "running" || Boolean(computer?.restartRequired);
	const showContainerControls = !isLocalMode && !isNativeRemote && (containerDetailsOpen || forcedContainerDetails);

	return (
		<div className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-3">
			<BotActionError message={actionError} onDismiss={() => setActionError(null)} />

			{/* Workspace / Remote Desktop Card */}
			{isLocalMode ? (
				<div className="omp-bot-card flex items-center justify-between gap-2.5 p-3">
					<div className="flex min-w-0 items-center gap-2">
						<FolderOpen size={15} className="shrink-0 text-(--omp-accent)" />
						<div className="min-w-0">
							<div className="text-omp-xs font-semibold text-(--omp-text)">{t("bots.workspace")}</div>
							<div title={effectiveWorkDir || undefined} className="truncate text-omp-xxs text-(--omp-muted)">
								{effectiveWorkDir ? displayWorkspacePath(effectiveWorkDir) : t("bots.localWorkspaceReady")}
							</div>
						</div>
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						{effectiveWorkDir &&
							typeof window !== "undefined" &&
							typeof window.omp?.system?.openPath === "function" && (
								<Button size="sm" variant="secondary" onClick={handleOpenLocalFolder}>
									{t("themePicker.custom.openFolder")}
								</Button>
							)}
					</div>
				</div>
			) : isNativeRemote ? (
				<div className="omp-bot-card flex items-center justify-between gap-2.5 p-3">
					<div className="min-w-0">
						<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
							<span
								aria-hidden="true"
								className={cx(
									"size-1.5 shrink-0 rounded-full",
									computer?.state === "running" ? "bg-(--omp-success)" : "bg-(--omp-dim)",
								)}
							/>
							<span className="truncate">{t("bots.hostSwitcher.backendNative")}</span>
						</div>
						<div
							title={effectiveWorkDir || undefined}
							className="mt-0.5 truncate text-omp-xxs text-(--omp-muted)"
						>
							{effectiveWorkDir ? displayWorkspacePath(effectiveWorkDir) : t("bots.remoteNativeReady")}
						</div>
					</div>
					<Button size="sm" variant="ghost" onClick={onOpenSettings}>
						{t("bots.hostSettings")}
					</Button>
				</div>
			) : (
				<div className="omp-bot-card p-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div className="min-w-0">
							<div className="text-omp-xs font-semibold text-(--omp-text)">
								{t("bots.desktopTitle", { name: bot.name })}
							</div>
							<div className="truncate text-omp-xxs text-(--omp-muted)">
								{effectiveWorkDir ? displayWorkspacePath(effectiveWorkDir) : t("bots.remoteOnly")}
							</div>
						</div>
						<div className="flex flex-wrap items-center gap-1.5">
							{effectiveTakeoverStart != null && <TakeoverElapsedBadge startedAt={effectiveTakeoverStart} />}
							{!isHeadless && computerState === "running" && (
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
									<Button
										size="sm"
										variant="secondary"
										disabled={takeoverBusy || isRemoteDisconnected}
										onClick={() => void handleRelease()}
									>
										<Play size={12} className="mr-1" />
										{t("bots.release")}
									</Button>
								) : (
									<Button
										size="sm"
										variant="secondary"
										disabled={computerState !== "running" || takeoverBusy || isRemoteDisconnected}
										onClick={() => setTakeoverConfirmOpen(true)}
									>
										<Hand size={12} className="mr-1" />
										{t("bots.takeover")}
									</Button>
								))}
						</div>
					</div>

					{/* VNC Viewport or Headless Status */}
					<div className="mt-2.5 flex flex-col gap-2">
						{isHeadless ? (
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
						) : vncExpanded ? (
							<div className="relative overflow-hidden rounded-lg border border-(--omp-border-muted) bg-black">
								<div className="flex items-center justify-between bg-(--omp-panel-bg) px-2.5 py-1 text-omp-xxs text-(--omp-muted)">
									<span className="inline-flex items-center gap-1">
										<Eye size={11} />
										{computer.takeover ? t("bots.mode.interactive") : t("bots.mode.watchOnly")}
									</span>
								</div>
								<div className="flex h-48 items-center justify-center bg-(--omp-panel-bg) text-omp-xs text-(--omp-muted)">
									{t("bots.desktopTitle", { name: bot.name })}
								</div>
							</div>
						) : vncLoading ? (
							<div className="omp-bot-surface-subtle flex h-44 items-center justify-center">
								<Spinner size="sm" />
							</div>
						) : vncError ? (
							<div className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-error)/35 bg-(--omp-error-dim) p-3 text-omp-xs text-(--omp-error)">
								<span className="min-w-0 flex-1 break-words">{vncError}</span>
								<Button
									size="sm"
									variant="secondary"
									disabled={isRemoteDisconnected}
									onClick={() => setVncRetrySeq(seq => seq + 1)}
								>
									{t("common.retry")}
								</Button>
							</div>
						) : workspaceActive && inlineVncUrl ? (
							<div className="relative overflow-hidden rounded-lg border border-(--omp-border-muted) bg-black">
								<div className="flex items-center justify-between bg-(--omp-panel-bg) px-2.5 py-1 text-omp-xxs text-(--omp-muted)">
									<span className="inline-flex items-center gap-1">
										<Eye size={11} />
										{computer.takeover ? t("bots.mode.interactive") : t("bots.mode.watchOnly")}
									</span>
								</div>
								<iframe
									className={cx("h-48 w-full border-0", !computer.takeover && "pointer-events-none")}
									src={inlineVncUrl}
									title={t("bots.desktopTitle", { name: bot.name })}
								/>
							</div>
						) : null}

						{/* Collapsible Docker Container Metrics & Lifecycle Controls */}
						<div className="omp-bot-surface-subtle p-2">
							<button
								type="button"
								aria-expanded={showContainerControls}
								onClick={() => {
									if (!forcedContainerDetails) setContainerDetailsOpen(prev => !prev);
								}}
								className="flex w-full items-center justify-between gap-2 text-omp-xxs text-(--omp-text-secondary) hover:text-(--omp-text)"
							>
								<span className="inline-flex items-center gap-1.5 font-medium">
									{showContainerControls ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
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
									<span>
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
								</span>
								<span className="inline-flex items-center gap-1 text-(--omp-muted)">
									<Container size={11} />
									{t(isHeadless ? "bots.container.profile.headless" : "bots.container.profile.desktop")}
								</span>
							</button>

							{showContainerControls && (
								<div className="mt-2 flex flex-col gap-2 border-t border-(--omp-border-muted)/60 pt-2">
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
												disabled={containerBusy || isRemoteDisconnected}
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
												disabled={containerBusy || isRemoteDisconnected}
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
													disabled={containerBusy || isRemoteDisconnected}
													onClick={() => void handleContainerAction("restart")}
												>
													<RotateCw size={11} className="mr-1" />
													{t("bots.container.restart")}
												</Button>
												<Button
													size="sm"
													variant="ghost"
													disabled={containerBusy || isRemoteDisconnected}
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
											disabled={containerBusy || isRemoteDisconnected}
											onClick={() => setRecreateConfirm({ open: true, pull: true })}
										>
											<ArrowUpCircle size={11} className="mr-1" />
											{t("bots.container.upgrade")}
										</Button>
										<button
											type="button"
											disabled={
												statsLoading || containerBusy || isRemoteDisconnected || computerState !== "running"
											}
											onClick={() => void loadStats()}
											aria-label={t("common.refresh")}
											className="ml-auto inline-flex items-center gap-1 text-omp-xxs text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-40"
										>
											<RefreshCw size={11} className={cx(statsLoading && "animate-spin")} />
										</button>
										{containerBusy && <Spinner size="sm" />}
									</div>
								</div>
							)}
						</div>
					</div>
				</div>
			)}

			{/* Clean Workspace Files */}
			<div
				className={cx(
					"omp-bot-card relative p-3 transition-colors",
					filesDragActive && "ring-2 ring-(--omp-accent) bg-(--omp-accent-dim)/25",
				)}
				data-bot-files-card=""
				onDragEnter={handleFilesDragEnter}
				onDragOver={handleFilesDragOver}
				onDragLeave={handleFilesDragLeave}
				onDrop={handleFilesDrop}
			>
				{filesDragActive && (
					<div
						data-bot-files-dropzone=""
						className="omp-drop-overlay pointer-events-none absolute inset-1.5 z-10 flex items-center justify-center rounded-lg border-2 border-dashed border-(--omp-accent) bg-(--omp-accent-dim) backdrop-blur-xs text-omp-xs font-medium text-(--omp-accent)"
					>
						<span className="rounded-full border border-(--omp-accent)/30 bg-(--omp-bg-elevated) px-3 py-1">
							{t("bots.files.dropHere")}
						</span>
					</div>
				)}
				<div className="flex items-center justify-between gap-2">
					<span className="text-omp-xs font-semibold text-(--omp-text)">{t("bots.filesTitle")}</span>
					<div className="flex items-center gap-1">
						{parentDir && (
							<Button
								size="sm"
								variant="ghost"
								aria-label={t("bots.parentDir")}
								onClick={() => handleNavigateDir(parentDir)}
							>
								<FolderUp size={13} />
							</Button>
						)}
						<Button
							size="sm"
							variant="ghost"
							data-files-new-file=""
							disabled={isRemoteDisconnected}
							aria-label={t("bots.files.newFile")}
							title={t("bots.files.newFile")}
							onClick={() => {
								setCreateKind(prev => (prev === "file" ? null : "file"));
								setCreateName("");
								setFileError(null);
							}}
						>
							<FilePlus size={13} />
						</Button>
						<Button
							size="sm"
							variant="ghost"
							data-files-new-folder=""
							disabled={isRemoteDisconnected}
							aria-label={t("bots.files.newFolder")}
							title={t("bots.files.newFolder")}
							onClick={() => {
								setCreateKind(prev => (prev === "folder" ? null : "folder"));
								setCreateName("");
								setFileError(null);
							}}
						>
							<FolderPlus size={13} />
						</Button>
						<Button
							size="sm"
							variant="ghost"
							data-files-toggle-hidden=""
							aria-pressed={showHiddenFiles}
							aria-label={t("bots.files.showHidden")}
							title={t("bots.files.showHidden")}
							onClick={() => setShowHiddenFiles(prev => !prev)}
							className={showHiddenFiles ? "text-(--omp-accent)" : undefined}
						>
							{showHiddenFiles ? <Eye size={13} /> : <EyeOff size={13} />}
						</Button>
						<Button
							size="sm"
							variant="ghost"
							disabled={isRemoteDisconnected}
							aria-label={t("bots.refreshFiles")}
							onClick={() => void refreshDir(currentDir)}
						>
							<RefreshCw size={13} />
						</Button>
						<input
							ref={uploadInputRef}
							type="file"
							multiple
							className="hidden"
							onChange={event => {
								if (event.target.files && event.target.files.length > 0) {
									handleUploadFiles(event.target.files);
								}
								event.currentTarget.value = "";
							}}
						/>
						<Button
							size="sm"
							variant="secondary"
							disabled={uploadingFile || isRemoteDisconnected}
							onClick={() => uploadInputRef.current?.click()}
						>
							<Upload size={12} className="mr-1" />
							{t("bots.upload")}
						</Button>
					</div>
				</div>

				{dirBreadcrumbs.length > 0 && (
					<nav
						aria-label={t("bots.filesTitle")}
						title={currentDir}
						className="mt-1.5 flex flex-wrap items-center gap-1 font-mono text-omp-xxs text-(--omp-muted)"
					>
						<button
							type="button"
							onClick={() => handleNavigateDir(".")}
							className="rounded px-1 hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
						>
							.
						</button>
						{dirBreadcrumbs.map((crumb, idx) => {
							const isLeaf = idx === dirBreadcrumbs.length - 1;
							return (
								<span key={crumb.path} className="inline-flex min-w-0 items-center gap-1">
									<span aria-hidden="true" className="opacity-50">
										/
									</span>
									{isLeaf ? (
										<span className="truncate text-(--omp-text-secondary)">{crumb.name}</span>
									) : (
										<button
											type="button"
											onClick={() => handleNavigateDir(crumb.path)}
											className="truncate rounded px-1 hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
										>
											{crumb.name}
										</button>
									)}
								</span>
							);
						})}
					</nav>
				)}

				{createKind && (
					<form
						data-files-create-form={createKind}
						onSubmit={event => {
							event.preventDefault();
							void handleCreateFileOrFolder();
						}}
						className="mt-2 flex items-center gap-1.5"
					>
						<Input
							fieldSize="xs"
							autoFocus
							data-files-create-input=""
							wrapperClassName="min-w-0 flex-1"
							disabled={creatingEntry}
							value={createName}
							onChange={event => setCreateName(event.target.value)}
							onKeyDown={event => {
								if (isImeKeyEvent(event.nativeEvent)) return;
								if (event.key === "Escape") {
									event.preventDefault();
									if (!creatingEntry) {
										setCreateKind(null);
										setCreateName("");
									}
								}
							}}
							placeholder={createKind === "folder" ? t("bots.files.newFolder") : t("bots.files.namePlaceholder")}
							className="min-h-7 font-mono"
						/>
						<Button type="submit" size="sm" variant="primary" disabled={!createName.trim() || creatingEntry}>
							{t("common.create")}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={creatingEntry}
							onClick={() => {
								setCreateKind(null);
								setCreateName("");
							}}
						>
							<X size={12} />
						</Button>
					</form>
				)}

				<div
					className={cx(
						"mt-2 flex flex-col divide-y divide-(--omp-border-muted) overflow-y-auto rounded-lg border border-(--omp-border) bg-(--omp-input-bg)",
						isLocalMode ? "max-h-96" : "max-h-48",
					)}
				>
					{entries.length === 0 ? (
						<div className="p-3 text-center text-omp-xs text-(--omp-muted)">{t("bots.noFiles")}</div>
					) : (
						entries.map(entry => {
							const isRenaming = renamingEntryPath === entry.path;
							const isCopied = copiedFilePath === entry.path;
							return (
								<div
									key={entry.path}
									data-bot-file-entry={entry.path}
									className={cx(
										"group/file flex items-center justify-between gap-1.5 px-2.5 py-1.5 text-omp-xs hover:bg-(--omp-selected-bg)",
										selectedFile === entry.path && "bg-(--omp-accent-dim) text-(--omp-accent)",
									)}
								>
									{isRenaming ? (
										<form
											data-file-rename-form={entry.path}
											onSubmit={event => {
												event.preventDefault();
												void handleCommitRenameEntry(entry);
											}}
											className="flex min-w-0 flex-1 items-center gap-1"
										>
											<input
												type="text"
												autoFocus
												data-file-rename-input={entry.path}
												disabled={renamingBusy}
												value={renameEntryDraft}
												onChange={event => setRenameEntryDraft(event.target.value)}
												onKeyDown={event => {
													if (event.key === "Escape") {
														event.preventDefault();
														setRenamingEntryPath(null);
													}
												}}
												className="min-w-0 flex-1 rounded border border-(--omp-accent) bg-(--omp-bg-elevated) px-1.5 py-0.5 font-mono text-omp-xxs text-(--omp-text) outline-none"
											/>
											<button
												type="submit"
												disabled={!renameEntryDraft.trim() || renamingBusy}
												aria-label={t("common.save")}
												className="rounded p-1 text-(--omp-accent) hover:bg-(--omp-accent-dim) disabled:opacity-40"
											>
												<Check size={11} />
											</button>
											<button
												type="button"
												disabled={renamingBusy}
												aria-label={t("common.cancel")}
												onClick={() => setRenamingEntryPath(null)}
												className="rounded p-1 text-(--omp-muted) hover:text-(--omp-text)"
											>
												<X size={11} />
											</button>
										</form>
									) : (
										<>
											<button
												type="button"
												onClick={() => void handleOpenEntry(entry)}
												className="flex min-w-0 flex-1 items-center justify-between gap-2 py-0.5 text-left"
											>
												<span className="flex min-w-0 items-center gap-2">
													{entry.kind === "dir" ? (
														<Folder size={13} className="shrink-0 text-(--omp-accent)" />
													) : (
														<FileText size={13} className="shrink-0 text-(--omp-muted)" />
													)}
													<span className="truncate">{entry.name}</span>
												</span>
												{entry.kind !== "dir" && (
													<span className="shrink-0 font-mono text-omp-xxs text-(--omp-dim)">
														{formatAttachmentSize(entry.size)}
													</span>
												)}
											</button>
											<div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover/file:opacity-100 focus-within:opacity-100">
												<button
													type="button"
													data-file-copy-path={entry.path}
													aria-label={isCopied ? t("bots.files.copiedPath") : t("bots.files.copyPath")}
													title={isCopied ? t("bots.files.copiedPath") : t("bots.files.copyPath")}
													onClick={event => {
														event.stopPropagation();
														handleCopyEntryPath(entry.path);
													}}
													className="rounded p-1 text-(--omp-dim) hover:bg-(--omp-bg-elevated) hover:text-(--omp-text)"
												>
													{isCopied ? (
														<Check size={11} className="text-(--omp-success)" />
													) : (
														<Copy size={11} />
													)}
												</button>
												<button
													type="button"
													data-file-rename={entry.path}
													disabled={isRemoteDisconnected}
													aria-label={t("bots.files.rename")}
													title={t("bots.files.rename")}
													onClick={event => {
														event.stopPropagation();
														setRenamingEntryPath(entry.path);
														setRenameEntryDraft(entry.name);
													}}
													className="rounded p-1 text-(--omp-dim) hover:bg-(--omp-bg-elevated) hover:text-(--omp-text) disabled:opacity-40"
												>
													<Pencil size={11} />
												</button>
												<button
													type="button"
													data-file-delete={entry.path}
													disabled={isRemoteDisconnected}
													aria-label={t("common.delete")}
													title={t("common.delete")}
													onClick={event => {
														event.stopPropagation();
														setDeleteEntryTarget(entry);
													}}
													className="rounded p-1 text-(--omp-dim) hover:bg-(--omp-error-dim) hover:text-(--omp-error) disabled:opacity-40"
												>
													<Trash2 size={11} />
												</button>
											</div>
										</>
									)}
								</div>
							);
						})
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
							<span
								title={selectedFile}
								className="min-w-0 flex-1 truncate font-mono text-omp-xxs text-(--omp-text-secondary)"
							>
								{selectedFile}
								{fileDirty && " *"}
							</span>
							<div className="flex shrink-0 items-center gap-1">
								<Button
									size="sm"
									variant="ghost"
									disabled={isRemoteDisconnected}
									aria-label={t("bots.download")}
									onClick={() => void handleDownload()}
								>
									<Download size={12} />
								</Button>
								{!fileUneditableReason && (
									<Button
										size="sm"
										variant="primary"
										disabled={!fileDirty || fileReading || fileSaving || isRemoteDisconnected}
										onClick={() => void handleSaveFile()}
									>
										{t("bots.write")}
									</Button>
								)}
							</div>
						</div>
						{fileUneditableReason ? (
							<div
								data-bot-file-uneditable={fileUneditableReason}
								className="omp-bot-surface-subtle flex flex-col gap-2 rounded-lg p-3 text-omp-xs text-(--omp-muted)"
							>
								{imagePreviewStatus === "loading" && (
									<div className="omp-bot-checkerboard flex h-32 items-center justify-center rounded-lg border border-(--omp-border-muted)">
										<Spinner size="sm" />
									</div>
								)}
								{imagePreviewStatus === "ready" && imagePreviewUrl && (
									<div className="omp-bot-checkerboard overflow-hidden rounded-lg border border-(--omp-border-muted) p-1.5">
										<ZoomableImage
											src={imagePreviewUrl}
											alt={selectedFile}
											className="mx-auto max-h-56 max-w-full rounded object-contain"
										/>
									</div>
								)}
								<div>
									{fileUneditableReason === "binary"
										? t("bots.computer.binaryFileHint")
										: t("bots.computer.largeFileHint", {
												size: formatAttachmentSize(selectedFileSize ?? MAX_EDITABLE_FILE_BYTES),
											})}
								</div>
								<div>
									<Button
										size="sm"
										variant="secondary"
										disabled={isRemoteDisconnected}
										onClick={() => void handleDownload()}
									>
										<Download size={12} className="mr-1" />
										{t("bots.download")}
									</Button>
								</div>
							</div>
						) : fileReading ? (
							<div className="omp-bot-surface-subtle flex h-28 items-center justify-center rounded-lg border border-(--omp-border)">
								<Spinner size="sm" />
							</div>
						) : (
							<TextArea
								aria-label={selectedFile || t("bots.filesTitle")}
								rows={5}
								value={fileContent}
								onChange={event => {
									fileEditVersionRef.current += 1;
									setFileContent(event.target.value);
									setFileDirty(true);
								}}
								className="font-mono text-omp-xxs"
							/>
						)}
					</div>
				)}
			</div>

			{/* Interactive xterm.js PTY Terminal across Local, Native Remote, and Docker hosts (F-29) */}
			<div data-bot-pty-section="" className="omp-bot-card p-3">
				<button
					type="button"
					data-bot-pty-toggle=""
					aria-expanded={ptyOpen}
					onClick={() => setPtyOpen(prev => !prev)}
					className="flex w-full items-center justify-between text-omp-xs font-medium text-(--omp-text-secondary) hover:text-(--omp-text)"
				>
					<span className="inline-flex items-center gap-1.5">
						{ptyOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
						<Terminal size={13} className="text-(--omp-accent)" />
						<span>{t("bots.terminal.interactiveTab")}</span>
					</span>
					<span className="text-omp-xxs text-(--omp-muted)">{t("bots.terminal")}</span>
				</button>
				{ptyOpen && (
					<div className="mt-2.5 border-t border-(--omp-border-muted)/60 pt-2.5">
						<BotTerminalPane
							botId={bot.id}
							disabled={
								isRemoteDisconnected ||
								bot.status === "stopped" ||
								(!isLocalMode && !isNativeRemote && computerState !== "running")
							}
						/>
					</div>
				)}
			</div>

			{/* Remote-only Advanced Tools (Clipboard & Shell), collapsed by default so everyday chat stays uncluttered */}
			{!isLocalMode && (
				<div className="omp-bot-card p-3">
					<button
						type="button"
						aria-expanded={remoteAdvancedOpen}
						onClick={() => setRemoteAdvancedOpen(prev => !prev)}
						className="flex w-full items-center justify-between text-omp-xs font-medium text-(--omp-muted) hover:text-(--omp-text)"
					>
						<span className="inline-flex items-center gap-1.5">
							{remoteAdvancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
							<span>{t("settings.tabs.advanced")}</span>
						</span>
						<span className="text-omp-xxs">
							{showClipboard ? `${t("bots.clipboard")} · ${t("bots.terminal")}` : t("bots.terminal")}
						</span>
					</button>

					{remoteAdvancedOpen && (
						<div className="mt-3 flex flex-col gap-3 border-t border-(--omp-border-muted)/60 pt-3">
							{/* Remote Clipboard */}
							{showClipboard && (
								<div className="flex flex-col gap-2">
									<button
										type="button"
										aria-expanded={clipboardOpen}
										onClick={() => setClipboardOpen(prev => !prev)}
										className="flex w-full items-center justify-between text-omp-xs font-medium text-(--omp-text)"
									>
										<span className="inline-flex items-center gap-1.5">
											<Clipboard size={12} />
											{t("bots.clipboard")}
										</span>
										<span className="text-omp-xxs text-(--omp-muted)">{clipboardOpen ? "−" : "+"}</span>
									</button>
									{clipboardOpen && (
										<div className="flex flex-col gap-2">
											<TextArea
												aria-label={t("bots.clipboard")}
												rows={2}
												value={clipboardText}
												onChange={event => {
													setClipboardText(event.target.value);
													setClipboardSaved(false);
												}}
											/>
											<div className="flex justify-end gap-1.5">
												<Button
													size="sm"
													variant="secondary"
													disabled={clipboardBusy || isRemoteDisconnected}
													onClick={() => void handleReadClipboard()}
												>
													{t("bots.read")}
												</Button>
												<Button
													size="sm"
													variant="primary"
													disabled={clipboardBusy || isRemoteDisconnected}
													onClick={() => void handleWriteClipboard()}
												>
													{clipboardSaved && <Check size={12} className="mr-1" />}
													{t("bots.write")}
												</Button>
											</div>
										</div>
									)}
								</div>
							)}

							{/* Remote Shell */}
							<div
								className={cx(
									"flex flex-col gap-2",
									showClipboard && "border-t border-(--omp-border-muted)/60 pt-2.5",
								)}
							>
								<div className="flex items-center justify-between gap-2">
									<span className="inline-flex items-center gap-1.5 text-omp-xs font-medium text-(--omp-text)">
										<Terminal size={12} />
										{t("bots.terminal")}
									</span>
									{terminalOutput && (
										<div className="flex items-center gap-2">
											<button
												type="button"
												aria-label={terminalCopied ? t("bots.remoteDeploy.copied") : t("links.copy")}
												onClick={() => void handleCopyTerminalOutput()}
												className="text-(--omp-muted) hover:text-(--omp-text)"
											>
												{terminalCopied ? <Check size={12} /> : <Copy size={12} />}
											</button>
											<button
												type="button"
												aria-label={t("bots.clearOutput")}
												onClick={() => setTerminalOutput("")}
												className="text-(--omp-muted) hover:text-(--omp-text)"
											>
												<Trash2 size={12} />
											</button>
										</div>
									)}
								</div>
								<div className="flex items-center gap-1.5">
									<Input
										fieldSize="xs"
										aria-label={t("bots.terminal")}
										wrapperClassName="min-w-0 flex-1"
										value={command}
										placeholder={
											isNativeRemote ? t("bots.commandPlaceholderLocal") : t("bots.commandPlaceholder")
										}
										onChange={event => {
											setCommand(event.target.value);
											if (historyIndex === -1) terminalDraftRef.current = event.target.value;
											setHistoryIndex(-1);
										}}
										onKeyDown={event => {
											if (isImeKeyEvent(event.nativeEvent)) return;
											if (event.key === "Enter") {
												event.preventDefault();
												void handleRunCommand();
											} else if (event.key === "ArrowUp" && history.length > 0) {
												event.preventDefault();
												if (historyIndex === -1) {
													terminalDraftRef.current = command;
												}
												const nextIdx = Math.min(history.length - 1, historyIndex + 1);
												setHistoryIndex(nextIdx);
												setCommand(history[nextIdx] ?? "");
											} else if (event.key === "ArrowDown" && historyIndex >= 0) {
												event.preventDefault();
												if (historyIndex === 0) {
													setHistoryIndex(-1);
													setCommand(terminalDraftRef.current);
												} else {
													const nextIdx = historyIndex - 1;
													setHistoryIndex(nextIdx);
													setCommand(history[nextIdx] ?? "");
												}
											}
										}}
										className="min-h-7 font-mono"
									/>
									<Button
										size="sm"
										variant="primary"
										className="shrink-0"
										disabled={!command.trim() || runningCmd || isRemoteDisconnected}
										onClick={() => void handleRunCommand()}
									>
										{t("bots.run")}
									</Button>
								</div>
								{terminalOutput && (
									<pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-lg border border-(--omp-border) bg-(--omp-input-bg) p-2 font-mono text-omp-xxs text-(--omp-text)">
										<OutputText text={terminalOutput} />
									</pre>
								)}
							</div>
						</div>
					)}
				</div>
			)}

			<ConfirmDialog
				open={workspaceActive && takeoverConfirmOpen}
				onCancel={() => setTakeoverConfirmOpen(false)}
				onConfirm={() => void handleConfirmTakeover()}
				title={t("bots.takeoverConfirmTitle")}
				message={isLocalMode ? t("bots.takeoverConfirmLocal") : t("bots.takeoverConfirmRemote")}
				confirmLabel={t("bots.takeover")}
				cancelLabel={t("common.cancel")}
			/>

			<ConfirmDialog
				open={workspaceActive && recreateConfirm.open}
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

			<ConfirmDialog
				open={workspaceActive && deleteEntryTarget !== null}
				onCancel={() => {
					if (!deletingEntry) setDeleteEntryTarget(null);
				}}
				onConfirm={() => void handleConfirmDeleteEntry()}
				title={t("bots.files.deleteTitle")}
				message={
					deleteEntryTarget
						? t(deleteEntryTarget.kind === "dir" ? "bots.files.deleteDirConfirm" : "bots.files.deleteConfirm", {
								name: deleteEntryTarget.name,
							})
						: ""
				}
				confirmLabel={t("common.delete")}
				cancelLabel={t("common.cancel")}
				busy={deletingEntry}
			/>

			<ConfirmDialog
				open={workspaceActive && pendingSwitchAction !== null}
				onCancel={() => setPendingSwitchAction(null)}
				onConfirm={() => {
					const action = pendingSwitchAction;
					setPendingSwitchAction(null);
					setFileDirty(false);
					action?.();
				}}
				title={t("bots.unsavedChangesTitle")}
				message={t("bots.unsavedFileChangesMessage")}
				confirmLabel={t("bots.discardChanges")}
				cancelLabel={t("common.cancel")}
			/>

			<Modal
				open={workspaceActive && vncExpanded}
				onClose={() => setVncExpanded(false)}
				title={t("bots.desktopTitle", { name: bot.name })}
				size="full"
			>
				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-panel-bg) px-3 py-1.5 text-omp-xs">
						<div className="flex items-center gap-2 text-(--omp-muted)">
							<Eye size={13} />
							<span>{computer?.takeover ? t("bots.mode.interactive") : t("bots.mode.watchOnly")}</span>
							{effectiveTakeoverStart != null && (
								<TakeoverElapsedBadge startedAt={effectiveTakeoverStart} iconSize={10} />
							)}
						</div>
						<div className="flex flex-wrap items-center gap-1.5">
							{showClipboard && (
								<Button
									size="sm"
									variant="ghost"
									data-vnc-modal-clipboard-toggle=""
									aria-expanded={modalClipboardOpen}
									disabled={isRemoteDisconnected}
									onClick={() => setModalClipboardOpen(prev => !prev)}
								>
									<Clipboard size={12} className="mr-1" />
									{t("bots.clipboard")}
								</Button>
							)}
							<Button
								size="sm"
								variant="ghost"
								data-vnc-modal-screenshot=""
								disabled={computerState !== "running" || screenshotBusy || isRemoteDisconnected}
								onClick={() => void handleCaptureVncScreenshot()}
							>
								{screenshotBusy ? (
									<Spinner size="sm" className="mr-1" />
								) : (
									<Camera size={12} className="mr-1" />
								)}
								{t("bots.computer.screenshot")}
							</Button>
							{computer?.takeover ? (
								<Button
									size="sm"
									variant="secondary"
									disabled={takeoverBusy || isRemoteDisconnected}
									onClick={() => void handleRelease()}
								>
									<Play size={12} className="mr-1" />
									{t("bots.release")}
								</Button>
							) : (
								<Button
									size="sm"
									variant="primary"
									disabled={computerState !== "running" || takeoverBusy || isRemoteDisconnected}
									onClick={() => setTakeoverConfirmOpen(true)}
								>
									<Hand size={12} className="mr-1" />
									{t("bots.takeover")}
								</Button>
							)}
						</div>
					</div>
					<BotActionError message={actionError} onDismiss={() => setActionError(null)} />
					{screenshotNotice && (
						<div
							data-vnc-screenshot-notice=""
							className="rounded-lg border border-(--omp-success)/35 bg-(--omp-success-dim) px-2.5 py-1.5 text-omp-xxs text-(--omp-success)"
						>
							{screenshotNotice}
						</div>
					)}
					{showClipboard && modalClipboardOpen && (
						<div
							data-vnc-modal-clipboard=""
							className="flex flex-col gap-2 rounded-lg border border-(--omp-border-muted) bg-(--omp-panel-bg) p-2.5"
						>
							<TextArea
								aria-label={t("bots.clipboard")}
								rows={2}
								value={clipboardText}
								onChange={event => {
									setClipboardText(event.target.value);
									setClipboardSaved(false);
								}}
							/>
							<div className="flex justify-end gap-1.5">
								<Button
									size="sm"
									variant="secondary"
									disabled={clipboardBusy || isRemoteDisconnected}
									onClick={() => void handleReadClipboard()}
								>
									{t("bots.read")}
								</Button>
								<Button
									size="sm"
									variant="primary"
									disabled={clipboardBusy || isRemoteDisconnected}
									onClick={() => void handleWriteClipboard()}
								>
									{clipboardSaved && <Check size={12} className="mr-1" />}
									{t("bots.write")}
								</Button>
							</div>
						</div>
					)}
					{computerState !== "running" ? (
						<div className="omp-bot-surface-subtle flex h-[70vh] flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-(--omp-border-muted) p-6 text-center text-omp-xs text-(--omp-muted)">
							<span>{t("bots.computerOffline")}</span>
							<div className="flex items-center gap-2">
								<Button
									size="sm"
									variant="primary"
									disabled={containerBusy || isRemoteDisconnected}
									onClick={() => void handleContainerAction("start")}
								>
									<Play size={12} className="mr-1" />
									{t("bots.container.start")}
								</Button>
								<Button size="sm" variant="secondary" onClick={() => setVncExpanded(false)}>
									{t("common.close")}
								</Button>
							</div>
						</div>
					) : vncError ? (
						<div className="flex items-center justify-between gap-2 rounded-lg border border-(--omp-error)/35 bg-(--omp-error-dim) p-3 text-omp-xs text-(--omp-error)">
							<span className="min-w-0 flex-1 break-words">{vncError}</span>
							<Button
								size="sm"
								variant="secondary"
								disabled={isRemoteDisconnected}
								onClick={() => setVncRetrySeq(seq => seq + 1)}
							>
								{t("common.retry")}
							</Button>
						</div>
					) : modalVncUrl ? (
						<iframe
							className={cx(
								"h-[70vh] w-full rounded-lg border border-(--omp-border) bg-black",
								!computer?.takeover && "pointer-events-none",
							)}
							src={modalVncUrl}
							title={t("bots.desktopTitle", { name: bot.name })}
						/>
					) : (
						<div className="omp-bot-surface-subtle flex h-[70vh] items-center justify-center rounded-lg border border-(--omp-border)">
							<Spinner size="sm" />
						</div>
					)}
				</div>
			</Modal>
		</div>
	);
}
