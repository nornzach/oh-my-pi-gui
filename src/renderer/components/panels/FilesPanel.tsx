/**
 * Files panel: workspace file tree sourced via the dedicated `fs:explore` /
 * `fs:read` / `fs:read-image` main-process IPC (node:fs — cross-platform, works
 * with no live agent session), in-drawer preview, and @mention insertion via
 * the "omp:insert-mention" window event.
 */

import {
	AtSign,
	Check,
	Copy,
	ExternalLink as ExternalLinkIcon,
	Eye,
	EyeOff,
	File,
	FilePlus2,
	FileX,
	Folder,
	FolderOpen,
	FolderPlus,
	FolderX,
	Pencil,
	RefreshCw,
	Trash2,
	X,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type DocumentPage, HTML_DOCUMENT, OFFICE_DOCUMENT, TABLE_DOCUMENT } from "../../../shared/document-preview";
import type { FileEditFailure, FsTreeEntry } from "../../../shared/ipc-types";
import { isSessionOutputPath } from "../../../shared/session-output";
import { describeError } from "../../lib/errors";
import { setFileDraft, useFileDrafts } from "../../lib/file-drafts";
import { basename, copyText, formatBytes } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { isSelectAll } from "../../lib/keymap";
import { MarkdownRenderer } from "../../lib/markdown";
import { limitFilePreview } from "../../lib/preview";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Spinner } from "../common";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { FilePreviewImageContext, ZoomableImage } from "../common/ImageViewer";
import { showPathMenu } from "../common/LinkMenu";
import { type TreeNode, TreeView } from "../common/TreeView";
import { PathLink } from "../tools/PathLink";
import { DelimitedTable, DocumentPreview } from "./DocumentPreview";
import { FileTabStrip } from "./FileTabStrip";
import {
	EMPTY_FILE_TABS,
	hasFormattedPreview,
	projectRelativeFile,
	useFileTabs,
	type WorkspaceFileTab,
} from "./file-tabs";
import { useWorkspaceExplorer } from "./use-workspace-explorer";
import { FileLabel, PanelEmpty, PanelSearch, PanelToolbar, ToolbarIconButton } from "./workspace-ui";

const WorkspaceFileEditor = lazy(() => import("./WorkspaceFileEditor").then(m => ({ default: m.WorkspaceFileEditor })));

const PREVIEW_MAX_BYTES = 200_000;
const SVG_NAME = /\.svg$/i;
const SVG_MIME = "image/svg+xml";
const VIDEO_NAME = /\.(?:mp4|m4v|mov|webm)$/i;
const AUDIO_NAME = /\.(?:mp3|m4a|wav|aac|flac|ogg|oga|opus)$/i;

interface PreviewImage {
	url: string;
	mime: string | null;
	bytes?: number;
}

interface PreviewMedia {
	kind: "video" | "audio";
	url: string;
}

interface PreviewState {
	path: string;
	content: string | null;
	image: PreviewImage | null;
	media: PreviewMedia | null;
	pages: DocumentPage[] | null;
	/** What to say about the file when there is nothing of it to show. */
	notice: { title: string; hint?: string } | null;
	loading: boolean;
	truncated: boolean;
}

const NOTHING_LOADED = {
	content: null,
	image: null,
	media: null,
	pages: null,
	notice: null,
	loading: false,
	truncated: false,
};

function expandedFolders(path: string): string[] {
	const parts = path.split("/");
	return parts.map((_, index) => `dir:${parts.slice(0, index + 1).join("/")}`);
}

/** Select exactly `node`'s text, as the browser's own select-all would select the page. */
function selectContents(node: Node): void {
	const selection = window.getSelection();
	if (!selection) return;
	const range = document.createRange();
	range.selectNodeContents(node);
	selection.removeAllRanges();
	selection.addRange(range);
}

/** Fits the panel's width; a click opens the full-window viewer to zoom in. */
function ImagePreview({
	image,
	name,
	contentRef,
	onFailed,
}: {
	image: PreviewImage;
	name: string;
	contentRef: (node: HTMLElement | null) => void;
	onFailed: () => void;
}) {
	const [pixels, setPixels] = useState<string | null>(null);
	return (
		<div ref={contentRef} className="flex min-h-full flex-col items-center justify-center gap-2 p-4">
			<ZoomableImage
				src={image.url}
				alt={name}
				className="omp-image-checker block h-auto max-w-full rounded-md border border-(--omp-border-muted)"
				onLoad={event => {
					const { naturalWidth, naturalHeight } = event.currentTarget;
					// A vector has no pixel size of its own; the browser would report a default.
					if (image.mime !== SVG_MIME && naturalWidth > 0) setPixels(`${naturalWidth} × ${naturalHeight}`);
				}}
				onError={onFailed}
			/>
			{(pixels || image.bytes !== undefined) && (
				<span className="text-omp-xs text-(--omp-dim)">
					{[pixels, image.bytes === undefined ? null : formatBytes(image.bytes)].filter(Boolean).join(" · ")}
				</span>
			)}
		</div>
	);
}

export function FilesPanel() {
	const t = useT();
	const tabId = useRuntimeTabId();
	const cwd = useSessionStore(state => state.cwd);
	const sessionFile = useSessionStore(state => state.sessionFile);
	const sessionScope = `${tabId ?? ""}\0${sessionFile ?? ""}`;
	const requestedPath = useUiStore(s => s.filePreviewPath);
	const requestedLine = useUiStore(s => s.filePreviewLine);
	const requestId = useUiStore(s => s.filePreviewRequestId);
	const filePreviewImage = useUiStore(s => s.filePreviewImage);
	const openFilePreview = useUiStore(s => s.openFilePreview);
	const closeFilePreview = useUiStore(s => s.closeFilePreview);
	const workspace = useFileTabs(state => state.workspaces.get(cwd) ?? EMPTY_FILE_TABS);
	const activeTab = filePreviewImage
		? undefined
		: workspace.tabs.find(
				tab =>
					tab.id === workspace.activeId &&
					(!isSessionOutputPath(tab.path) || workspace.sessionScope === sessionScope),
			);
	const filePreviewPath = activeTab?.path ?? null;
	const filePreviewLine = activeTab?.line ?? null;
	useLayoutEffect(() => {
		const changed = useFileTabs.getState().scopeSession(cwd, sessionScope);
		if (changed && requestedPath && isSessionOutputPath(requestedPath)) {
			closeFilePreview();
			return;
		}
		if (requestedPath) useFileTabs.getState().open(cwd, requestedPath, requestedLine, requestId);
	}, [cwd, sessionScope, requestedPath, requestedLine, requestId, closeFilePreview]);
	const previewVersion = useRef(0);
	const mediaUrlRef = useRef<PreviewMedia | null>(null);
	const releaseCurrentMedia = useCallback(() => {
		const current = mediaUrlRef.current;
		if (!current) return;
		mediaUrlRef.current = null;
		if (current.kind === "video") void window.omp?.fs?.releaseVideo?.(current.url);
		else void window.omp?.fs?.releaseAudio?.(current.url);
	}, []);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const { directories, query, term, setQuery, showIgnored, setShowIgnored, search, refresh } = useWorkspaceExplorer(
		cwd,
		tabId,
		expanded,
	);
	const [preview, setPreview] = useState<PreviewState | null>(null);
	const [refreshNonce, setRefreshNonce] = useState(0);
	const refreshAll = useCallback(() => {
		refresh();
		setRefreshNonce(n => n + 1);
	}, [refresh]);
	const [treeShare, setTreeShare] = useState(32);
	const [editError, setEditError] = useState<{ id: string; failure: FileEditFailure; detail?: string } | null>(null);
	const [closingTab, setClosingTab] = useState<WorkspaceFileTab | null>(null);
	const [creating, setCreating] = useState<"file" | "directory" | null>(null);
	const [createPath, setCreatePath] = useState("");
	const [renaming, setRenaming] = useState(false);
	const [renameSource, setRenameSource] = useState<string | null>(null);
	const [renamePath, setRenamePath] = useState("");
	const [deletingPath, setDeletingPath] = useState<string | null>(null);
	const [fsBusy, setFsBusy] = useState(false);
	const fsBusyRef = useRef(false);
	const activeTabIdRef = useRef(tabId);
	activeTabIdRef.current = tabId;
	const activeCwdRef = useRef(cwd);
	activeCwdRef.current = cwd;
	const copiedTimerRef = useRef<number | null>(null);
	const hasFsCrud = typeof window.omp?.fs?.createEntry === "function";
	const panelRef = useRef<HTMLDivElement>(null);
	const resizing = useRef(false);

	const treePath = filePreviewPath ? projectRelativeFile(cwd, filePreviewPath) : null;

	// biome-ignore lint/correctness/useExhaustiveDependencies: expansion belongs to the active workspace.
	useEffect(() => setExpanded(new Set()), [cwd, tabId]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: rebuild the selected path after switching workspaces.
	useEffect(() => {
		if (!treePath?.includes("/")) return;
		const ancestors = expandedFolders(treePath.slice(0, treePath.lastIndexOf("/")));
		setExpanded(current => new Set([...current, ...ancestors]));
	}, [treePath, cwd, tabId]);

	const draftId = activeTab?.id ?? "";
	const hasDraft = useFileDrafts(state => state.drafts.has(draftId));
	const editStatus = editError?.id === draftId ? editError : null;

	function removeTab(tab: WorkspaceFileTab) {
		if (useFileDrafts.getState().drafts.get(tab.id)?.saving) return;
		useFileTabs.getState().remove(cwd, tab.id);
		setFileDraft(tab.id, null);
		setClosingTab(null);
		if (tab.id !== activeTab?.id) return;
		const remaining = useFileTabs.getState().workspaces.get(cwd);
		const next = remaining?.tabs.find(item => item.id === remaining.activeId);
		if (next) openFilePreview(next.path);
		else closeFilePreview();
	}

	function requestTabClose(tab: WorkspaceFileTab) {
		const draft = useFileDrafts.getState().drafts.get(tab.id);
		if (draft && draft.content !== draft.initial) setClosingTab(tab);
		else removeTab(tab);
	}

	// Reset inline CRUD bars and pending delete/discard dialogs whenever workspace or tab switches.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset local form state on navigation.
	useEffect(() => {
		setRenaming(false);
		setRenameSource(null);
	}, [filePreviewPath, tabId]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset creation/deletion state on workspace switch.
	useEffect(() => {
		setCreating(null);
		setDeletingPath(null);
		setClosingTab(null);
	}, [cwd, tabId]);
	useEffect(
		() => () => {
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
		},
		[],
	);

	const startCreate = (kind: "file" | "directory") => {
		const normalized = treePath?.replace(/\\/g, "/");
		const parentPrefix = normalized?.includes("/") ? normalized.slice(0, normalized.lastIndexOf("/") + 1) : "";
		setCreating(kind);
		setCreatePath(parentPrefix);
	};

	const submitCreate = async () => {
		if (fsBusyRef.current) return;
		const trimmed = createPath.trim();
		if (!creating || !trimmed || !window.omp?.fs?.createEntry) {
			setCreating(null);
			return;
		}
		const originTabId = tabId;
		const originCwd = cwd;
		const kind = creating;
		fsBusyRef.current = true;
		setFsBusy(true);
		try {
			const result = await window.omp.fs.createEntry({
				path: trimmed,
				kind,
				tabId: originTabId ?? undefined,
			});
			if (activeTabIdRef.current !== originTabId || activeCwdRef.current !== originCwd) return;
			if (!result.ok) {
				toast({
					variant: "error",
					title: t("filesPanel.crudFailed"),
					message: result.error ?? t("common.unknownError"),
				});
				return;
			}
			setCreating(null);
			setCreatePath("");
			refresh();
			toast({
				variant: "success",
				message: t(kind === "file" ? "filesPanel.fileCreated" : "filesPanel.folderCreated"),
			});
			if (kind === "file" && result.path) openFilePreview(result.path);
		} catch (error) {
			toast({ variant: "error", title: t("filesPanel.crudFailed"), message: describeError(error) });
		} finally {
			fsBusyRef.current = false;
			setFsBusy(false);
		}
	};

	const submitRename = async () => {
		if (fsBusyRef.current) return;
		const target = renamePath.trim();
		const source = renameSource;
		if (!source || !target || target === source || !window.omp?.fs?.renameEntry) {
			setRenaming(false);
			setRenameSource(null);
			return;
		}
		// Never silently discard unsaved or in-flight edits when renaming an open file.
		const currentDraft = activeTab ? useFileDrafts.getState().drafts.get(activeTab.id) : undefined;
		if (currentDraft && (currentDraft.saving || currentDraft.content !== currentDraft.initial)) {
			toast({ variant: "warning", message: t("filesPanel.unsaved") });
			return;
		}
		const originTabId = tabId;
		const originCwd = cwd;
		const originTab = activeTab;
		fsBusyRef.current = true;
		setFsBusy(true);
		try {
			const result = await window.omp.fs.renameEntry({
				fromPath: source,
				toPath: target,
				tabId: originTabId ?? undefined,
			});
			if (activeTabIdRef.current !== originTabId || activeCwdRef.current !== originCwd) return;
			if (!result.ok) {
				toast({
					variant: "error",
					title: t("filesPanel.crudFailed"),
					message: result.error ?? t("common.unknownError"),
				});
				return;
			}
			setRenaming(false);
			setRenameSource(null);
			if (originTab) removeTab(originTab);
			refresh();
			toast({ variant: "success", message: t("filesPanel.renamed") });
			if (result.path) openFilePreview(result.path);
		} catch (error) {
			toast({ variant: "error", title: t("filesPanel.crudFailed"), message: describeError(error) });
		} finally {
			fsBusyRef.current = false;
			setFsBusy(false);
		}
	};

	const confirmDelete = async () => {
		if (fsBusyRef.current) return;
		const target = deletingPath;
		setDeletingPath(null);
		if (!target || !window.omp?.fs?.deleteEntry) return;
		const normCwd = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
		const winCaseInsensitive = /^[a-z]:\//i.test(normCwd);
		const normComparable = (p: string): string => {
			let slash = p.replace(/\\/g, "/").replace(/\/+$/, "");
			if (normCwd) {
				const cmpSlash = winCaseInsensitive ? slash.toLowerCase() : slash;
				const cmpCwd = winCaseInsensitive ? normCwd.toLowerCase() : normCwd;
				if (cmpSlash === cmpCwd) slash = "";
				else if (cmpSlash.startsWith(`${cmpCwd}/`)) slash = slash.slice(normCwd.length + 1);
			}
			slash = slash.replace(/^\.\//, "");
			return winCaseInsensitive ? slash.toLowerCase() : slash;
		};
		const normalizedTarget = normComparable(target);
		const matchesDeleted = (tabPath: string): boolean => {
			const norm = normComparable(tabPath);
			return norm === normalizedTarget || (normalizedTarget.length > 0 && norm.startsWith(`${normalizedTarget}/`));
		};
		const affectedTabs = workspace.tabs.filter(tab => matchesDeleted(tab.path));
		const drafts = useFileDrafts.getState().drafts;
		if (
			affectedTabs.some(tab => {
				const draft = drafts.get(tab.id);
				return Boolean(draft && (draft.saving || draft.content !== draft.initial));
			})
		) {
			toast({ variant: "warning", message: t("filesPanel.unsaved") });
			return;
		}
		const originTabId = tabId;
		const originCwd = cwd;
		const originActiveId = activeTab?.id ?? null;
		fsBusyRef.current = true;
		setFsBusy(true);
		try {
			const result = await window.omp.fs.deleteEntry({
				path: target,
				tabId: originTabId ?? undefined,
			});
			if (activeTabIdRef.current !== originTabId || activeCwdRef.current !== originCwd) return;
			if (!result.ok) {
				toast({
					variant: "error",
					title: t("filesPanel.crudFailed"),
					message: result.error ?? t("common.unknownError"),
				});
				return;
			}
			// Remove all affected tabs before selecting the next active tab so we never
			// switch preview focus onto another tab that is also being removed.
			let removedActive = false;
			for (const tab of affectedTabs) {
				useFileTabs.getState().remove(originCwd, tab.id);
				setFileDraft(tab.id, null);
				if (tab.id === originActiveId) removedActive = true;
			}
			if (removedActive) {
				const remaining = useFileTabs.getState().workspaces.get(originCwd);
				const next = remaining?.tabs.find(item => item.id === remaining.activeId);
				if (next) openFilePreview(next.path);
				else closeFilePreview();
			}
			refresh();
			toast({ variant: "success", message: t("filesPanel.deleted") });
		} catch (error) {
			toast({ variant: "error", title: t("filesPanel.crudFailed"), message: describeError(error) });
		} finally {
			fsBusyRef.current = false;
			setFsBusy(false);
		}
	};

	const openPreview = useCallback(
		async (path: string) => {
			const version = ++previewVersion.current;
			releaseCurrentMedia();
			setPreview({ ...NOTHING_LOADED, path, loading: true });
			try {
				if (VIDEO_NAME.test(path) && typeof window.omp?.fs?.openVideo === "function") {
					const opened = await window.omp.fs.openVideo(path, tabId ?? undefined).catch(() => null);
					if (version !== previewVersion.current) {
						if (opened?.url) void window.omp?.fs?.releaseVideo?.(opened.url);
						return;
					}
					if (opened?.url) {
						const media: PreviewMedia = { kind: "video", url: opened.url };
						mediaUrlRef.current = media;
						setPreview({ ...NOTHING_LOADED, path, media });
						return;
					}
				}
				if (AUDIO_NAME.test(path) && typeof window.omp?.fs?.openAudio === "function") {
					const opened = await window.omp.fs.openAudio(path, tabId ?? undefined).catch(() => null);
					if (version !== previewVersion.current) {
						if (opened?.url) void window.omp?.fs?.releaseAudio?.(opened.url);
						return;
					}
					if (opened?.url) {
						const media: PreviewMedia = { kind: "audio", url: opened.url };
						mediaUrlRef.current = media;
						setPreview({ ...NOTHING_LOADED, path, media });
						return;
					}
				}
				if (OFFICE_DOCUMENT.test(path)) {
					const document = await window.omp.fs.documentPreview(path, false, tabId ?? undefined);
					if (version !== previewVersion.current) return;
					setPreview({
						...NOTHING_LOADED,
						path,
						pages: document.kind === "document" ? document.pages : null,
						truncated: document.kind === "document" && document.incomplete,
						notice: document.kind === "document" ? null : { title: t("filesPanel.binary") },
					});
					return;
				}
				const result = tabId
					? await window.omp.fs.read(path, PREVIEW_MAX_BYTES, tabId)
					: await window.omp.fs.read(path, PREVIEW_MAX_BYTES);
				if (version !== previewVersion.current) return;
				if (!result.ok) {
					setPreview({
						...NOTHING_LOADED,
						path,
						notice: { title: t("filesPanel.readFailed"), hint: describeError(result.error) },
					});
					return;
				}
				// Binary content is an image or it isn't, whatever its name says. SVG
				// is text, so only its name says to draw it.
				const read =
					result.binary || SVG_NAME.test(path)
						? await window.omp.fs.readImage(path, tabId ?? undefined).catch(() => null)
						: null;
				if (version !== previewVersion.current) return;
				const image = read?.ok && read.dataUrl ? { url: read.dataUrl, mime: read.mime, bytes: read.size } : null;
				if (result.binary && !image) {
					const notice = read?.tooLarge
						? {
								title: t("filesPanel.imageTooLarge"),
								hint: t("filesPanel.imageTooLargeHint", { size: formatBytes(read.size) }),
							}
						: { title: t("filesPanel.binary") };
					setPreview({ ...NOTHING_LOADED, path, notice });
					return;
				}
				setPreview({
					...NOTHING_LOADED,
					path,
					content: result.binary ? null : result.content,
					truncated: result.truncated,
					image,
				});
			} catch (error) {
				if (version !== previewVersion.current) return;
				setPreview({
					...NOTHING_LOADED,
					path,
					notice: { title: t("filesPanel.readFailed"), hint: describeError(error) },
				});
			}
		},
		[releaseCurrentMedia, t, tabId],
	);

	// The bytes passed the sniff but didn't decode. An SVG still has its source to show.
	const onImageFailed = useCallback(() => {
		setPreview(current => {
			if (!current) return current;
			const notice = current.content
				? null
				: { title: t("filesPanel.imageFailed"), hint: t("filesPanel.imageFailedHint") };
			return { ...current, image: null, notice };
		});
	}, [t]);

	const onMediaFailed = useCallback(() => {
		releaseCurrentMedia();
		setPreview(current =>
			current ? { ...current, media: null, notice: { title: t("filesPanel.binary") } } : current,
		);
	}, [releaseCurrentMedia, t]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: requestId and refreshNonce re-read the file from disk.
	useEffect(() => {
		if (filePreviewPath) void openPreview(filePreviewPath);
		else {
			releaseCurrentMedia();
			setPreview(null);
		}
		return () => {
			previewVersion.current++;
			releaseCurrentMedia();
		};
	}, [filePreviewPath, openPreview, releaseCurrentMedia, requestId, refreshNonce]);

	const insertMention = useCallback(
		(path: string) => {
			window.dispatchEvent(new CustomEvent("omp:insert-mention", { detail: { path, tabId } }));
		},
		[tabId],
	);

	// Wire file activation: clicking a file previews it, clicking a dir toggles.
	const onNodeClick = useCallback(
		(id: string) => {
			if (id.startsWith("file:")) openFilePreview(id.slice(5));
			else if (id.startsWith("dir:")) {
				if (term) {
					setQuery("");
					setExpanded(prev => new Set([...prev, ...expandedFolders(id.slice(4))]));
					return;
				}
				setExpanded(prev => {
					const next = new Set(prev);
					if (next.has(id)) next.delete(id);
					else next.add(id);
					return next;
				});
			}
		},
		[openFilePreview, term, setQuery],
	);

	const directory = term ? search : directories.get("");
	const nodes = useMemo<TreeNode[]>(() => {
		const toNode = (entry: FsTreeEntry): TreeNode => {
			const id = `${entry.kind}:${entry.path}`;
			const isDir = entry.kind === "dir";
			const children = directories.get(entry.path);
			const entries = children?.entries ?? entry.children;
			return {
				id,
				label: term ? <FileLabel path={entry.path} /> : entry.name,
				icon: isDir ? expanded.has(id) ? <FolderOpen size={14} /> : <Folder size={14} /> : <File size={14} />,
				onClick: () => onNodeClick(id),
				onContextMenu: event => showPathMenu(event, entry.path, tabId),
				hasChildren: isDir && !term && (!entries || entries.length > 0 || children?.ok === false),
				children:
					isDir && !term
						? children?.ok === false
							? [
									{
										id: `error:${entry.path}`,
										label: <span title={children.error}>{t("filesPanel.unavailable")}</span>,
									},
								]
							: entries?.map(toNode)
						: undefined,
			};
		};
		return (directory?.entries ?? []).map(toNode);
	}, [directory, directories, term, expanded, onNodeClick, tabId, t]);

	const activePreview = preview?.path === filePreviewPath ? preview : null;
	const formattedFile = !!filePreviewPath && hasFormattedPreview(filePreviewPath);
	const formattedPreview = formattedFile && activeTab?.view === "preview";
	const previewDraft = useFileDrafts(state => {
		if (!formattedPreview) return undefined;
		const draft = state.drafts.get(draftId);
		return draft && (draft.saving || draft.content !== draft.initial) ? draft.content : undefined;
	});
	// An SVG draws on the same terms: a link that named a line wants its source.
	const previewImage = filePreviewLine === null || !activePreview?.content ? (activePreview?.image ?? null) : null;
	const editing = hasDraft && !formattedPreview && !previewImage && !activePreview?.media;
	const wantsEditor =
		!isSessionOutputPath(filePreviewPath ?? "") &&
		!formattedPreview &&
		!previewImage &&
		!activePreview?.media &&
		typeof activePreview?.content === "string" &&
		typeof window.omp?.fs?.openEdit === "function";
	// Reload disk content into clean drafts whenever the file is opened, revisited (requestId),
	// switched from Preview to Source, or manually refreshed — never clobbering dirty/saving drafts.
	// biome-ignore lint/correctness/useExhaustiveDependencies: requestId and refreshNonce re-sync clean drafts from disk.
	useEffect(() => {
		if (!filePreviewPath || !wantsEditor) return;
		const existing = useFileDrafts.getState().drafts.get(draftId);
		if (existing && (existing.saving || existing.content !== existing.initial)) return;
		let cancelled = false;
		setEditError(null);
		void window.omp.fs
			.openEdit({ path: filePreviewPath, tabId: tabId ?? undefined })
			.then(result => {
				if (cancelled) return;
				if (result.ok) {
					const latest = useFileDrafts.getState().drafts.get(draftId);
					if (latest && (latest.saving || latest.content !== latest.initial)) return;
					if (!latest || latest.revision !== result.revision || latest.content !== result.content) {
						setFileDraft(draftId, {
							initial: result.content,
							content: result.content,
							revision: result.revision,
						});
					}
				} else if (!useFileDrafts.getState().drafts.has(draftId)) {
					setEditError({ id: draftId, failure: result.reason, detail: result.detail });
				}
			})
			.catch(error => {
				if (!cancelled && !useFileDrafts.getState().drafts.has(draftId)) {
					setEditError({ id: draftId, failure: "io", detail: describeError(error) });
				}
			});
		return () => {
			cancelled = true;
		};
	}, [draftId, filePreviewPath, tabId, wantsEditor, requestId, refreshNonce]);
	const fallbackPreview = useMemo(
		() =>
			formattedPreview
				? { content: "", lineCount: 0, truncated: false }
				: limitFilePreview(activePreview?.content ?? ""),
		[activePreview?.content, formattedPreview],
	);
	const previewLines = formattedPreview ? 0 : fallbackPreview.lineCount;
	const [copied, setCopied] = useState(false);

	// A link that named a line (`src/a.ts:42`) lands on it: scrolled into view
	// a third of the way down, with the line marked.
	const markedLine =
		filePreviewLine !== null && filePreviewLine >= 1 && filePreviewLine <= previewLines ? filePreviewLine : null;
	const previewScrollRef = useRef<HTMLDivElement>(null);
	/** The file's text (code or rendered Markdown), without the line numbers. */
	const previewContentRef = useRef<HTMLElement | null>(null);
	const setPreviewContent = useCallback((node: HTMLElement | null) => {
		previewContentRef.current = node;
	}, []);
	const gutterNumbers = useMemo(() => {
		if (previewLines <= 0) return { prefix: "", marked: null as number | null, suffix: "" };
		if (markedLine === null) {
			const lines = new Array<number>(previewLines);
			for (let i = 0; i < previewLines; i++) lines[i] = i + 1;
			return { prefix: lines.join("\n"), marked: null, suffix: "" };
		}
		const before: number[] = [];
		for (let i = 1; i < markedLine; i++) before.push(i);
		const after: number[] = [];
		for (let i = markedLine + 1; i <= previewLines; i++) after.push(i);
		return {
			prefix: before.length > 0 ? `${before.join("\n")}\n` : "",
			marked: markedLine,
			suffix: after.length > 0 ? `\n${after.join("\n")}` : "",
		};
	}, [previewLines, markedLine]);
	const gutterRef = useRef<HTMLDivElement>(null);
	const [lineBand, setLineBand] = useState<{ top: number; height: number } | null>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: the rows are measured from the DOM, so a newly loaded file at the same line must measure again.
	useLayoutEffect(() => {
		const gutter = gutterRef.current;
		const scroller = previewScrollRef.current;
		const row = markedLine && gutter ? gutter.querySelector<HTMLElement>("[data-marked]") : null;
		if (!gutter || !scroller || !row) {
			setLineBand(null);
			return;
		}
		const top = gutter.offsetTop + row.offsetTop;
		setLineBand({ top, height: row.offsetHeight });
		scroller.scrollTop = Math.max(0, top - scroller.clientHeight / 3);
	}, [markedLine, activePreview?.content]);

	const hasPreview = Boolean(filePreviewPath || filePreviewImage);
	const previewBody =
		filePreviewPath && activeTab ? (
			<div className="omp-file-preview flex min-h-0 min-w-0 flex-1 flex-col">
				<PanelToolbar className="omp-file-preview-toolbar gap-1 border-b border-(--omp-border-muted) pl-1.5">
					<span className="omp-file-preview-label min-w-0 flex-1 px-1 text-omp-sm font-medium">
						<FileLabel path={filePreviewPath} />
					</span>
					{formattedFile && (
						<div className="omp-segmented no-drag flex shrink-0">
							{(["source", "preview"] as const).map(view => (
								<button
									aria-pressed={activeTab.view === view}
									className="rounded px-2 py-1 text-omp-xs aria-pressed:bg-(--omp-selected-bg)"
									key={view}
									onClick={() => useFileTabs.getState().changeView(cwd, activeTab.id, view)}
									type="button"
								>
									{t(`filesPanel.${view}`)}
								</button>
							))}
						</div>
					)}
					<ToolbarIconButton
						label={t(copied ? "filesPanel.copied" : "filesPanel.copyPath")}
						onClick={() =>
							void copyText(filePreviewPath).then(ok => {
								if (!ok) return;
								setCopied(true);
								if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
								copiedTimerRef.current = window.setTimeout(() => {
									copiedTimerRef.current = null;
									setCopied(false);
								}, 1400);
							})
						}
					>
						{copied ? <Check size={14} className="text-(--omp-success)" /> : <Copy size={14} />}
					</ToolbarIconButton>
					<ToolbarIconButton
						label={t("filesPanel.insertMention")}
						onClick={() => {
							insertMention(filePreviewPath);
						}}
					>
						<AtSign size={14} />
					</ToolbarIconButton>
					{hasFsCrud && !isSessionOutputPath(filePreviewPath) && (
						<>
							<ToolbarIconButton
								disabled={fsBusy}
								label={t("filesPanel.rename")}
								onClick={() => {
									const source = treePath ?? filePreviewPath;
									setRenameSource(source);
									setRenamePath(source);
									setRenaming(prev => !prev);
								}}
							>
								<Pencil size={13} />
							</ToolbarIconButton>
							<ToolbarIconButton
								disabled={fsBusy}
								label={t("filesPanel.moveToTrash")}
								onClick={() => setDeletingPath(treePath ?? filePreviewPath)}
							>
								<Trash2 size={13} />
							</ToolbarIconButton>
						</>
					)}
					<PathLink
						path={filePreviewPath}
						external
						label={t("filesPanel.openExternal")}
						className="omp-pressable flex size-7 shrink-0 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) hover:no-underline"
					>
						<ExternalLinkIcon size={14} />
					</PathLink>
				</PanelToolbar>
				{renaming && (
					<div className="flex shrink-0 items-center gap-1.5 border-b border-(--omp-border-muted) px-2.5 py-1.5">
						<input
							aria-label={t("filesPanel.renamePlaceholder")}
							autoFocus
							className="min-w-0 flex-1 rounded border border-(--omp-border) bg-transparent px-2 py-0.5 font-mono text-omp-xs text-(--omp-text) outline-none focus:border-(--omp-accent)"
							disabled={fsBusy}
							onChange={e => setRenamePath(e.target.value)}
							onKeyDown={e => {
								if (isImeKeyEvent(e)) return;
								if (e.key === "Enter") {
									e.preventDefault();
									void submitRename();
								} else if (e.key === "Escape") {
									e.preventDefault();
									e.stopPropagation();
									setRenaming(false);
									setRenameSource(null);
								}
							}}
							placeholder={t("filesPanel.renamePlaceholder")}
							type="text"
							value={renamePath}
						/>
						<Button disabled={fsBusy} onClick={() => void submitRename()} size="sm">
							{t("common.save")}
						</Button>
						<Button
							disabled={fsBusy}
							onClick={() => {
								setRenaming(false);
								setRenameSource(null);
							}}
							size="sm"
							variant="ghost"
						>
							{t("common.cancel")}
						</Button>
					</div>
				)}
				{!formattedPreview && editStatus && (
					<p className="shrink-0 px-3 py-2 text-omp-sm text-(--omp-error)" role="alert" title={editStatus.detail}>
						{t(`filesPanel.editError.${editStatus.failure}`)}
					</p>
				)}
				{editing ? (
					<Suspense
						fallback={
							<div className="flex items-center gap-2 p-4">
								<Spinner size="sm" />
								<span className="text-omp-sm text-(--omp-dim)">{t("filesPanel.reading")}</span>
							</div>
						}
					>
						<WorkspaceFileEditor
							key={draftId}
							draftId={draftId}
							path={filePreviewPath}
							tabId={tabId}
							line={filePreviewLine}
							lineRequest={activeTab.lineRequest}
						/>
					</Suspense>
				) : (
					<div
						ref={previewScrollRef}
						tabIndex={-1}
						data-file-preview=""
						onKeyDown={event => {
							if (!isSelectAll(event) || !previewContentRef.current) return;
							event.preventDefault();
							selectContents(previewContentRef.current);
						}}
						className="min-h-0 flex-1 overflow-auto bg-(--omp-code-bg) outline-none"
					>
						{!activePreview || activePreview.loading || (wantsEditor && !editStatus) ? (
							<div className="flex items-center gap-2 p-4">
								<Spinner size="sm" />
								<span className="text-omp-sm text-(--omp-dim)">{t("filesPanel.reading")}</span>
							</div>
						) : activePreview.notice ? (
							<PanelEmpty icon={FileX} title={activePreview.notice.title} hint={activePreview.notice.hint} />
						) : previewImage ? (
							<ImagePreview
								image={previewImage}
								name={basename(filePreviewPath)}
								contentRef={setPreviewContent}
								onFailed={onImageFailed}
							/>
						) : activePreview.media ? (
							<div
								ref={setPreviewContent}
								className="flex min-h-full flex-col items-center justify-center gap-3 p-4"
							>
								{activePreview.media.kind === "video" ? (
									<video
										controls
										playsInline
										preload="metadata"
										className="max-h-[70vh] max-w-full rounded-md border border-(--omp-border-muted)"
										src={activePreview.media.url}
										onError={onMediaFailed}
									>
										<track kind="captions" />
									</video>
								) : (
									<audio
										aria-label={basename(filePreviewPath)}
										controls
										preload="metadata"
										className="w-full max-w-md rounded-md"
										src={activePreview.media.url}
										onError={onMediaFailed}
									>
										<track kind="captions" />
									</audio>
								)}
							</div>
						) : activePreview.pages ? (
							<DocumentPreview
								key={filePreviewPath}
								title={basename(filePreviewPath)}
								pages={activePreview.pages}
								incomplete={activePreview.truncated}
							/>
						) : formattedPreview && HTML_DOCUMENT.test(filePreviewPath) ? (
							<DocumentPreview
								key={filePreviewPath}
								title={basename(filePreviewPath)}
								pages={[{ html: previewDraft ?? activePreview.content ?? "" }]}
							/>
						) : formattedPreview && TABLE_DOCUMENT.test(filePreviewPath) ? (
							<DelimitedTable content={previewDraft ?? activePreview.content ?? ""} path={filePreviewPath} />
						) : formattedPreview ? (
							<div ref={setPreviewContent} className="mx-auto max-w-3xl px-5 py-4 text-omp-md text-(--omp-text)">
								<FilePreviewImageContext.Provider value={true}>
									<MarkdownRenderer
										content={previewDraft ?? activePreview.content ?? ""}
										sourcePath={filePreviewPath}
									/>
								</FilePreviewImageContext.Provider>
								{previewDraft === undefined && activePreview.truncated && (
									<div className="mt-3 text-omp-xs text-(--omp-dim)">
										{t("filesPanel.truncated", { kb: PREVIEW_MAX_BYTES / 1000 })}
									</div>
								)}
							</div>
						) : (
							<div className="relative flex min-w-max py-2 font-mono text-omp-xs leading-[1.6]">
								{lineBand && (
									<div
										aria-hidden="true"
										data-marked-line={markedLine ?? undefined}
										className="pointer-events-none absolute inset-x-0 bg-[var(--omp-accent)]/12"
										style={{ top: lineBand.top, height: lineBand.height }}
									/>
								)}
								<div
									ref={gutterRef}
									aria-hidden="true"
									className="sticky left-0 shrink-0 select-none whitespace-pre bg-(--omp-code-bg) pr-3 pl-3 text-right text-(--omp-dim) opacity-70"
								>
									{gutterNumbers.prefix}
									{gutterNumbers.marked !== null && (
										<span data-marked="" className="inline-block font-semibold text-(--omp-accent)">
											{gutterNumbers.marked}
										</span>
									)}
									{gutterNumbers.suffix}
								</div>
								<pre ref={setPreviewContent} className="m-0 pr-4 whitespace-pre text-(--omp-text) [tab-size:4]">
									{fallbackPreview.content}
									{(fallbackPreview.truncated || activePreview.truncated) && (
										<span className="text-(--omp-dim)">
											{"\n"}
											{fallbackPreview.truncated
												? t("filesPanel.truncatedLines", { lines: fallbackPreview.lineCount })
												: t("filesPanel.truncated", { kb: PREVIEW_MAX_BYTES / 1000 })}
										</span>
									)}
								</pre>
							</div>
						)}
					</div>
				)}
			</div>
		) : filePreviewImage ? (
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				<PanelToolbar className="gap-1 border-b border-(--omp-border-muted)">
					<ToolbarIconButton label={t("filesPanel.back")} onClick={closeFilePreview}>
						<X size={14} />
					</ToolbarIconButton>
					<span className="min-w-0 flex-1 truncate text-omp-sm font-medium">{filePreviewImage.label}</span>
				</PanelToolbar>
				<div className="min-h-0 flex-1 overflow-auto" data-file-preview="">
					<ZoomableImage
						src={filePreviewImage.src}
						alt={filePreviewImage.label}
						className="omp-image-checker mx-auto block h-auto max-w-full object-contain p-3"
					/>
				</div>
			</div>
		) : null;

	const resizeTree = (share: number) => setTreeShare(Math.round(Math.min(74, Math.max(17, share))));

	return (
		<div
			className="grid h-full min-h-0"
			ref={panelRef}
			style={{
				gridTemplateColumns: hasPreview
					? `minmax(0, ${100 - treeShare}fr) 5px minmax(7rem, ${treeShare}fr)`
					: "minmax(0, 1fr)",
			}}
		>
			{hasPreview && (
				<section className="flex min-h-0 min-w-0 flex-col">
					<FileTabStrip
						tabs={workspace.tabs}
						activeId={activeTab?.id}
						onActivate={tab => openFilePreview(tab.path)}
						onClose={requestTabClose}
					/>
					{previewBody}
				</section>
			)}
			{hasPreview && (
				<div
					aria-label={t("filesPanel.resize")}
					aria-orientation="vertical"
					aria-valuemin={17}
					aria-valuemax={74}
					aria-valuenow={treeShare}
					className="z-10 cursor-col-resize touch-none border-x border-(--omp-border-muted) hover:bg-(--omp-accent) focus-visible:bg-(--omp-accent)"
					role="separator"
					tabIndex={0}
					onKeyDown={event => {
						if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
						event.preventDefault();
						resizeTree(treeShare + (event.key === "ArrowLeft" ? 5 : -5));
					}}
					onPointerDown={event => {
						resizing.current = true;
						event.currentTarget.setPointerCapture(event.pointerId);
					}}
					onPointerMove={event => {
						const bounds = panelRef.current?.getBoundingClientRect();
						if (resizing.current && bounds?.width)
							resizeTree(((bounds.right - event.clientX) / bounds.width) * 100);
					}}
					onLostPointerCapture={() => {
						resizing.current = false;
					}}
				/>
			)}
			<section className="flex min-h-0 min-w-0 flex-col">
				<PanelToolbar className="gap-1 px-2">
					<span className="min-w-0 flex-1 truncate text-omp-sm font-medium">{t("filesPanel.title")}</span>
					{hasFsCrud && (
						<>
							<ToolbarIconButton
								disabled={fsBusy}
								label={t("filesPanel.newFile")}
								onClick={() => startCreate("file")}
							>
								<FilePlus2 size={14} />
							</ToolbarIconButton>
							<ToolbarIconButton
								disabled={fsBusy}
								label={t("filesPanel.newFolder")}
								onClick={() => startCreate("directory")}
							>
								<FolderPlus size={14} />
							</ToolbarIconButton>
						</>
					)}
					<ToolbarIconButton
						label={t(showIgnored ? "filesPanel.hideIgnored" : "filesPanel.showIgnored")}
						pressed={showIgnored}
						onClick={() => setShowIgnored(!showIgnored)}
					>
						{showIgnored ? <EyeOff size={14} /> : <Eye size={14} />}
					</ToolbarIconButton>
					<ToolbarIconButton label={t("cmd.dirs")} onClick={() => useUiStore.getState().openWorkspaceDirs()}>
						<FolderOpen size={14} />
					</ToolbarIconButton>
					<ToolbarIconButton label={t("filesPanel.refresh")} disabled={!directory} onClick={refreshAll}>
						<RefreshCw size={14} />
					</ToolbarIconButton>
				</PanelToolbar>
				{creating && (
					<div className="flex shrink-0 items-center gap-1 px-2 pb-1.5">
						<input
							aria-label={t(
								creating === "file" ? "filesPanel.newFilePlaceholder" : "filesPanel.newFolderPlaceholder",
							)}
							autoFocus
							className="min-w-0 flex-1 rounded border border-(--omp-border) bg-transparent px-2 py-1 font-mono text-omp-xs text-(--omp-text) outline-none focus:border-(--omp-accent)"
							disabled={fsBusy}
							onChange={e => setCreatePath(e.target.value)}
							onKeyDown={e => {
								if (isImeKeyEvent(e)) return;
								if (e.key === "Enter") {
									e.preventDefault();
									void submitCreate();
								} else if (e.key === "Escape") {
									e.preventDefault();
									e.stopPropagation();
									setCreating(null);
								}
							}}
							placeholder={t(
								creating === "file" ? "filesPanel.newFilePlaceholder" : "filesPanel.newFolderPlaceholder",
							)}
							type="text"
							value={createPath}
						/>
						<Button disabled={fsBusy || !createPath.trim()} onClick={() => void submitCreate()} size="sm">
							{t("filesPanel.create")}
						</Button>
						<ToolbarIconButton label={t("common.cancel")} onClick={() => setCreating(null)}>
							<X size={13} />
						</ToolbarIconButton>
					</div>
				)}
				<div className="shrink-0 px-2 pb-1.5">
					<PanelSearch label={t("filesPanel.search")} value={query} onChange={setQuery} />
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2">
					{!directory ? (
						<div className="flex items-center justify-center gap-2 py-10">
							<Spinner size="sm" />
							<span className="text-omp-sm text-(--omp-dim)">
								{t(term ? "common.loading" : "filesPanel.scanning")}
							</span>
						</div>
					) : !directory.ok ? (
						<PanelEmpty
							icon={FolderX}
							tone="error"
							title={t("filesPanel.unavailable")}
							hint={directory.error}
							action={
								<Button onClick={refresh} size="sm" variant="secondary">
									{t("filesPanel.retry")}
								</Button>
							}
						/>
					) : term && nodes.length === 0 ? (
						<p className="px-3 py-6 text-center text-omp-sm text-(--omp-dim)">{t("filesPanel.noMatch")}</p>
					) : (
						<TreeView
							emptyMessage={t("filesPanel.empty")}
							expanded={expanded}
							nodes={nodes}
							onExpandedChange={setExpanded}
							selectedId={treePath ? `file:${treePath}` : undefined}
						/>
					)}
				</div>
			</section>
			<ConfirmDialog
				open={closingTab !== null}
				title={t("filesPanel.discard")}
				message={t("filesPanel.discardHint")}
				confirmLabel={t("filesPanel.discard")}
				onConfirm={() => closingTab && removeTab(closingTab)}
				onCancel={() => setClosingTab(null)}
			/>
			<ConfirmDialog
				confirmLabel={t("filesPanel.moveToTrash")}
				message={t("filesPanel.moveToTrashHint", { path: deletingPath ?? "" })}
				onCancel={() => setDeletingPath(null)}
				onConfirm={() => void confirmDelete()}
				open={deletingPath !== null}
				title={t("filesPanel.moveToTrash")}
			/>
		</div>
	);
}
