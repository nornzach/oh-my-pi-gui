import {
	Archive,
	ArchiveRestore,
	ArrowDownAZ,
	AtSign,
	BarChart3,
	Bot,
	Brain,
	CalendarClock,
	CheckCheck,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	ClockArrowDown,
	Coins,
	Columns2,
	Command,
	Copy,
	ExternalLink,
	Folder,
	FolderMinus,
	FolderPlus,
	GitBranchPlus,
	GitPullRequest,
	GripVertical,
	Keyboard,
	Link2,
	ListChecks,
	LoaderCircle,
	type LucideIcon,
	MessageCircle,
	MessageSquareWarning,
	MoreHorizontal,
	Palette,
	PanelLeft,
	Pencil,
	Pin,
	PinOff,
	Plug,
	Plus,
	Puzzle,
	RefreshCw,
	Rows2,
	Search,
	Settings,
	Square,
	SquareCheck,
	SquarePen,
	SquareTerminal,
	Tag,
	TextSearch,
	Trash2,
	Wrench,
	X,
} from "lucide-react";
import {
	type ComponentType,
	Fragment,
	type DragEvent as ReactDragEvent,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { SessionInfo } from "../../../shared/ipc-types";
import { useAwaitingConfirmation, useAwaitingConfirmationTabIds } from "../../hooks/use-awaiting-confirmation";
import { useSessionList } from "../../hooks/use-session-list";
import { dropSessionNow, openNewSessionFromSidebar, openSessionFromSidebar } from "../../hooks/use-session-switch";
import { useViewportWidth } from "../../hooks/use-viewport-width";
import { avatarHue, basename, cx, formatTimeAgo } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import {
	compileKeymap,
	formatChordDisplay,
	formatPlatformShortcutText,
	formatShortcutList,
	KEYMAP_ACTIONS,
	onEscape,
} from "../../lib/keymap";
import { startFolderDrag } from "../../lib/session-folder-drag";
import {
	copySessionId,
	copySessionLink,
	insertSessionReference,
	startSessionReferenceDrag,
} from "../../lib/session-reference";
import { shortModelId } from "../../lib/session-search";
import { sessionDisplayTitle, subagentHandlePrefix } from "../../lib/session-title";
import {
	buildSessionTree,
	isSubagentSession,
	listedSessions,
	orderSessionForest,
	type SessionNode,
	sessionParents,
} from "../../lib/session-tree";
import { type NavDropPlacement, pinNavItemId, resolveSidebarNavigation, unpinNavItemId } from "../../lib/sidebar-nav";
import { useTabRpc } from "../../lib/tab-rpc";
import { tabSignalPresentation } from "../../lib/tab-signal";
import { pickWorkspaceDirectory } from "../../lib/workspace-dirs";
import { useAgentPagesStore } from "../../stores/agent-pages";
import { useBotAttentionStore } from "../../stores/bot-attention";
import { useSchedulerStore } from "../../stores/scheduler";
import { useSessionStore } from "../../stores/session";
import { DEFAULT_FOLDER, folderMembership, tabFolderKey, useSessionFolders } from "../../stores/session-folders";
import { sessionRuntime } from "../../stores/session-runtime-context";
import { normalizeSessionTag, SESSION_TAG_PRESETS, useSidebarPrefs } from "../../stores/sidebar-prefs";
import { usePendingSkillReviews } from "../../stores/skill-review";
import { type SplitAxis, useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { activeWorkspacePage, useEffectiveKeymapOverrides, useUiStore, type WorkspacePageId } from "../../stores/ui";
import {
	SessionAgentsScope,
	type SidebarAgentsInfo,
	transcriptKey,
	useSidebarAgentTranscripts,
} from "../agents/SidebarAgents";
import { BotBrandLogo } from "../bots/avatar/BotBrandLogo";
import { Button } from "../common";
import { ConfirmDialog } from "../common/ConfirmDialog";
import { anchorFromEvent, ContextMenu, type ContextMenuAnchor } from "../common/ContextMenu";
import { hasBlockingPopup, isTopmostDialog, registerDialogLayer } from "../common/dialog-layer";
import { Glide } from "../common/Glide";
import { InlineConfirm } from "../common/InlineConfirm";
import { LangSwitcher } from "../common/LangSwitcher";
import { ProjectSettingsDialog } from "../dialogs/ProjectSettingsDialog";
import { useSchedulerUnreadNoticeCount } from "./NotificationBell";
import { AddToSessionFolders, type FolderPicker, SessionFolderTree } from "./SessionFolders";
import { SidebarQuotas } from "./SidebarQuotas";

const STATUS_COLOR: Record<SessionInfo["status"], string> = {
	complete: "var(--omp-success)",
	interrupted: "var(--omp-warning)",
	aborted: "var(--omp-warning)",
	error: "var(--omp-error)",
	pending: "var(--omp-dim)",
	unknown: "var(--omp-dim)",
};

const STATUS_LABEL_KEY: Record<SessionInfo["status"], string> = {
	complete: "sidebar.status.complete",
	interrupted: "sidebar.status.interrupted",
	aborted: "sidebar.status.aborted",
	error: "sidebar.status.error",
	pending: "sidebar.status.pending",
	unknown: "sidebar.status.unknown",
};

interface WorkspaceGroup {
	cwd: string;
	name: string;
	sessions: SessionInfo[];
}

/** A delete the row, context menu or selection bar queued, awaiting the confirmation dialog. */
type PendingDelete =
	| { kind: "session"; session: SessionInfo }
	| { kind: "group"; group: WorkspaceGroup }
	| { kind: "selection"; sessions: SessionInfo[] };

/** Two sessions open as a split pair of tabs, by session file in pane order. */
interface SessionPair {
	key: string;
	first: string;
	second: string;
	axis: SplitAxis;
	/** The pair is the one on screen. */
	onScreen: boolean;
}

/** One drawn session row. Children follow their parent; a pair's rows share a frame key. */
interface SessionRowSpec {
	session: SessionInfo;
	depth: number;
	/** Child sessions listed under this row while its family is open. */
	childCount: number;
	expanded: boolean;
	parentPath?: string;
	/** Another child of the same parent follows: this level's tree line runs on below the row. */
	moreSiblings: boolean;
	/** Depths of the ancestors whose tree line runs past this row. */
	guides: readonly number[];
	/** A folded family that holds the session on screen. */
	holdsActive: boolean;
	inPair: boolean;
	pair?: SessionPair;
	/** Rows drawn inside a pair's frame: both roots, each followed by its open family. */
	frame?: string;
}

/** Tree lines line up with the parent's signal dot, as the agent rows under a session do. */
function treeLineX(depth: number): number {
	return 1 + Math.min(depth, 6) * 14;
}

const GROUP_SESSION_LIMIT = 6;

interface SectionSlice {
	visible: readonly SessionRowSpec[];
	hiddenCount: number;
	expandable: boolean;
	expanded: boolean;
}

/**
 * Fold long sections past {@link GROUP_SESSION_LIMIT} top-level sessions while keeping
 * split-pair frames, expanded child trees, and any pinned (active/selected/editing) unit intact.
 */
function sliceSectionSpecs(
	specs: readonly SessionRowSpec[],
	keepVisible: (spec: SessionRowSpec) => boolean,
	isExpanded: boolean,
): SectionSlice {
	const units: { specs: SessionRowSpec[]; rootCount: number; pinned: boolean }[] = [];
	let index = 0;
	while (index < specs.length) {
		const current = specs[index];
		if (!current) break;
		const unitSpecs: SessionRowSpec[] = [];
		if (current.frame) {
			const frame = current.frame;
			while (index < specs.length && specs[index]?.frame === frame) {
				unitSpecs.push(specs[index] as SessionRowSpec);
				index++;
			}
		} else {
			unitSpecs.push(current);
			index++;
			while (index < specs.length && (specs[index]?.depth ?? 0) > 0 && !specs[index]?.frame) {
				unitSpecs.push(specs[index] as SessionRowSpec);
				index++;
			}
		}
		const rootCount = unitSpecs.filter(spec => spec.depth === 0).length;
		const pinned = unitSpecs.some(keepVisible);
		units.push({ specs: unitSpecs, rootCount, pinned });
	}

	const totalRoots = units.reduce((sum, unit) => sum + unit.rootCount, 0);
	if (totalRoots <= GROUP_SESSION_LIMIT) {
		return { visible: specs, hiddenCount: 0, expandable: false, expanded: false };
	}

	const collapsedVisible: SessionRowSpec[] = [];
	let shownRoots = 0;
	let splitIndex = 0;
	for (; splitIndex < units.length; splitIndex++) {
		const unit = units[splitIndex];
		if (!unit) break;
		if (splitIndex > 0 && shownRoots + unit.rootCount > GROUP_SESSION_LIMIT) break;
		collapsedVisible.push(...unit.specs);
		shownRoots += unit.rootCount;
	}

	let hiddenCount = 0;
	for (let rest = splitIndex; rest < units.length; rest++) {
		const unit = units[rest];
		if (!unit) continue;
		if (unit.pinned) {
			collapsedVisible.push(...unit.specs);
		} else {
			hiddenCount += unit.rootCount;
		}
	}

	if (hiddenCount === 0) {
		return { visible: specs, hiddenCount: 0, expandable: false, expanded: false };
	}
	if (isExpanded) {
		return { visible: specs, hiddenCount: 0, expandable: true, expanded: true };
	}

	return {
		visible: collapsedVisible,
		hiddenCount,
		expandable: true,
		expanded: false,
	};
}

function modifiedAt(session: SessionInfo): number {
	const timestamp = Date.parse(session.modified);
	return Number.isFinite(timestamp) ? timestamp : 0;
}

function SidebarRowTitle({ className, prefix, title }: { className?: string; prefix?: string | null; title: string }) {
	if (!prefix) {
		return (
			<span className={cx("omp-sidebar-title min-w-0 flex-1 truncate", className)} title={title}>
				{title}
			</span>
		);
	}
	const fullTitle = `${prefix} — ${title}`;
	return (
		<span
			className={cx("omp-sidebar-title flex min-w-0 flex-1 items-baseline gap-1.5 overflow-hidden", className)}
			title={fullTitle}
		>
			<span className="max-w-[55%] shrink-0 truncate font-medium">{prefix}</span>
			<span className="min-w-0 flex-1 truncate text-[var(--omp-dim)]">{title}</span>
		</span>
	);
}

/** Workspace names compare as people read them: case-insensitive, numbers by value ("web2" before "web10"). */
const workspaceNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

export function Sidebar() {
	const tabRpc = useTabRpc();
	const t = useT();
	const folders = useSessionFolders(state => state.folders);
	const activeFolder = useSessionFolders(state => state.active);
	const [addToFolders, setAddToFolders] = useState<FolderPicker | null>(null);
	const keymapOverrides = useEffectiveKeymapOverrides();
	const workspacePage = useUiStore(activeWorkspacePage);
	const sidebarSessionModel = useUiStore(s => s.sidebarSessionModel);
	// The chords bound to each action, as the user configured them (none when turned off).
	const actionChords = useMemo(() => {
		const chords = new Map<string, string[]>();
		for (const [chord, action] of compileKeymap(KEYMAP_ACTIONS, keymapOverrides)) {
			chords.set(action, [...(chords.get(action) ?? []), chord]);
		}
		return chords;
	}, [keymapOverrides]);
	const primaryShortcut = (action: string) => {
		const chord = actionChords.get(action)?.[0];
		return chord ? formatChordDisplay(chord) : undefined;
	};
	const paletteShortcut = formatShortcutList(actionChords.get("palette") ?? []);
	const [defaultWorkspace, setDefaultWorkspace] = useState<string | null>(null);
	const switchPendingTo = useSessionStore(s => s.switchPending?.toId ?? null);
	// Resizable left rail (mirrors PanelContainer's right-rail drag, but the
	// handle sits on the right edge and dragging right grows the sidebar).
	const SIDEBAR_MIN = 180;
	const SIDEBAR_MAX = 420;
	const [sidebarWidth, setSidebarWidth] = useState(236);
	const viewportWidth = useViewportWidth();
	const sidebarLimit = Math.round(Math.max(152, Math.min(SIDEBAR_MAX, viewportWidth * 0.22)));
	const visibleSidebarWidth = Math.min(sidebarWidth, sidebarLimit);
	const sidebarWidthRef = useRef(236);
	// Layout widths persist like every other chrome pref; restored on mount.
	useEffect(() => {
		void window.omp.prefs
			.get("sidebarWidth")
			.then(value => {
				if (typeof value !== "number" || !Number.isFinite(value)) return;
				const clamped = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, value));
				sidebarWidthRef.current = clamped;
				setSidebarWidth(clamped);
			})
			.catch(() => {});
	}, []);
	const sidebarDragging = useRef(false);
	const startSidebarDrag = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
		sidebarDragging.current = true;
		e.currentTarget.setPointerCapture(e.pointerId);
	}, []);
	const onSidebarDrag = useCallback(
		(e: ReactPointerEvent<HTMLDivElement>) => {
			if (!sidebarDragging.current) return;
			const host = e.currentTarget.parentElement;
			if (!host) return;
			const hostRect = host.getBoundingClientRect();
			const clamped = Math.min(sidebarLimit, Math.max(SIDEBAR_MIN, e.clientX - hostRect.left));
			sidebarWidthRef.current = clamped;
			setSidebarWidth(clamped);
		},
		[sidebarLimit],
	);
	const endSidebarDrag = useCallback(() => {
		if (!sidebarDragging.current) return;
		sidebarDragging.current = false;
		void window.omp.prefs.set("sidebarWidth", sidebarWidthRef.current).catch(() => {});
	}, []);
	const [deleting, setDeleting] = useState(false);
	// Bulk deletes run one file at a time; the dialog counts them off.
	const [deleteProgress, setDeleteProgress] = useState<{ done: number; total: number } | null>(null);
	// Selection mode for bulk archive/delete: null while off. The anchor is the
	// last row clicked, the start of a ⇧-click range.
	const [selection, setSelection] = useState<ReadonlySet<string> | null>(null);
	const selectionAnchor = useRef<string | null>(null);
	const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
	const [expandedSections, setExpandedSections] = useState<Record<string, boolean>>({});
	// A session's family (its subagent sessions, forks and continuations) stays
	// folded until you open it, so the list reads as main sessions. The family
	// holding the session on screen opens by itself, keeping that row in view.
	const [openFamilies, setOpenFamilies] = useState<Record<string, boolean>>({});
	const setFamilyOpen = (sessionPath: string, open: boolean) => {
		setOpenFamilies(prev => ({ ...prev, [sessionPath]: open }));
	};
	const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
	const [renamingSessionPath, setRenamingSessionPath] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const renameSettledRef = useRef(false);
	// App, project and session menus.
	const [moreMenu, setMoreMenu] = useState<ContextMenuAnchor | null>(null);
	const moreButtonRef = useRef<HTMLButtonElement>(null);
	const [navMenu, setNavMenu] = useState<{ itemId: string; anchor: ContextMenuAnchor } | null>(null);
	const [draggingNavId, setDraggingNavId] = useState<string | null>(null);
	const [navDropTarget, setNavDropTarget] = useState<
		{ kind: "item"; id: string; side: NavDropPlacement } | { kind: "end" } | { kind: "more" } | null
	>(null);
	const moreMenuRef = useRef<HTMLDivElement>(null);
	const [groupMenu, setGroupMenu] = useState<{
		anchor: ContextMenuAnchor;
		group: WorkspaceGroup;
		trigger?: HTMLElement | null;
	} | null>(null);
	const [sessionMenu, setSessionMenu] = useState<{ anchor: ContextMenuAnchor; session: SessionInfo } | null>(null);
	const [tagMenu, setTagMenu] = useState<{ anchor: ContextMenuAnchor; session: SessionInfo } | null>(null);
	const [tagDraft, setTagDraft] = useState("");
	const tagMenuRef = useRef<HTMLDivElement>(null);
	const [quickFilter, setQuickFilter] = useState("");
	const [activeTagFilter, setActiveTagFilter] = useState<string | null>(null);
	// Workspace display alias rename (group header inline input).
	const [projectSettings, setProjectSettings] = useState<WorkspaceGroup | null>(null);
	const tabs = useTabsStore(s => s.tabs);
	const activeTabId = useTabsStore(s => s.activeTabId);
	const activeTab = tabs.find(tab => tab.id === activeTabId);
	const tabGroups = useTabsStore(s => s.groups);
	const shownPair = useTabsStore(s => s.split);
	// Split pairs by session file (gui#30): a pair's rows sit together like its
	// merged tab chip, and follow it as pairs form, move or come apart.
	const sessionPairs = useMemo(() => {
		const pairs = new Map<string, SessionPair>();
		for (const group of tabGroups) {
			const first = tabs.find(tab => tab.id === group.firstTabId)?.sessionPath;
			const second = tabs.find(tab => tab.id === group.secondTabId)?.sessionPath;
			if (!first || !second) continue;
			const pair = { key: `${first}|${second}`, first, second, axis: group.axis, onScreen: group === shownPair };
			pairs.set(first, pair);
			pairs.set(second, pair);
		}
		return pairs;
	}, [tabGroups, tabs, shownPair]);
	const [hoveredPair, setHoveredPair] = useState<string | null>(null);
	const registeredWorkspaces = useSidebarPrefs(s => s.registeredWorkspaces);
	const pinnedGroups = useSidebarPrefs(s => s.pinnedGroups);
	const pinnedSessions = useSidebarPrefs(s => s.pinnedSessions);
	const pinnedNavIds = useSidebarPrefs(s => s.pinnedNavIds);
	const setPinnedNavIds = useSidebarPrefs(s => s.setPinnedNavIds);
	useEffect(() => {
		if (!moreMenu) return;
		const onDown = (event: PointerEvent) => {
			if (draggingNavId) return;
			const target = event.target as globalThis.Node | null;
			if (!moreMenuRef.current?.contains(target) && !moreButtonRef.current?.contains(target)) setMoreMenu(null);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event)) return;
			if (event.key === "Escape" || event.key === "Tab") {
				if (document.querySelector('[role="dialog"]')) return;
				event.preventDefault();
				setMoreMenu(null);
			}
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [moreMenu, draggingNavId]);
	const archivedPaths = useSidebarPrefs(s => s.archivedSessions);
	const archived = useMemo(() => new Set(archivedPaths), [archivedPaths]);
	const groupAliases = useSidebarPrefs(s => s.groupAliases);
	const sessionTags = useSidebarPrefs(s => s.sessionTags);
	const workspaceLastUsed = useSidebarPrefs(s => s.workspaceLastUsed);
	const workspaceSort = useSidebarPrefs(s => s.workspaceSort);
	const setWorkspaceSort = useSidebarPrefs(s => s.setWorkspaceSort);
	const touchWorkspace = useSidebarPrefs(s => s.touchWorkspace);
	const allAssignedTags = useMemo(() => {
		const set = new Set<string>();
		for (const tags of Object.values(sessionTags)) {
			for (const tag of tags) set.add(tag);
		}
		return [...set].sort((a, b) => a.localeCompare(b));
	}, [sessionTags]);
	useEffect(() => {
		if (!tagMenu) return;
		const panel = tagMenuRef.current;
		const unregister = registerDialogLayer(panel);
		const onDown = (event: PointerEvent) => {
			if (!tagMenuRef.current?.contains(event.target as globalThis.Node | null)) setTagMenu(null);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event) || event.key !== "Escape") return;
			const ownPanel = tagMenuRef.current;
			if (ownPanel && !isTopmostDialog(ownPanel)) return;
			if ((event.target as Partial<Element> | null)?.closest?.("[data-owns-escape]")) return;
			if (hasBlockingPopup(ownPanel)) return;
			event.preventDefault();
			setTagMenu(null);
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey, true);
		return () => {
			unregister();
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [tagMenu]);
	useEffect(() => {
		if (activeTagFilter && !allAssignedTags.includes(activeTagFilter)) {
			setActiveTagFilter(null);
		}
	}, [activeTagFilter, allAssignedTags]);
	const renameRef = useRef<HTMLInputElement>(null);
	const {
		sessions: sessionFiles,
		isLoading,
		error: listError,
		refresh,
		deleteSession,
		renameSession,
	} = useSessionList("global");
	// A string, so a tab's other changes don't recompute the list.
	const openSessionKeys = tabs.flatMap(tab => [tab.sessionPath ?? [], tab.sessionId ?? []]).join("\n");
	const { sessions: allSessions, heirs } = useMemo(() => {
		const open = new Set(openSessionKeys.split("\n"));
		return listedSessions(sessionFiles, session => open.has(session.path) || open.has(session.id));
	}, [openSessionKeys, sessionFiles]);
	const folderSessions = useMemo(() => {
		if (folders.length === 0) return allSessions;
		const membership = folderMembership(folders);
		return allSessions.filter(session =>
			activeFolder === DEFAULT_FOLDER
				? !membership.has(session.path)
				: membership.get(session.path)?.includes(activeFolder),
		);
	}, [activeFolder, allSessions, folders]);
	const isFilteringSessions = quickFilter.trim().length > 0 || activeTagFilter !== null;
	const sessions = useMemo(() => {
		const q = quickFilter.trim().toLowerCase();
		if (!q && !activeTagFilter) return folderSessions;
		return folderSessions.filter(session => {
			const tags = sessionTags[session.path] ?? [];
			if (activeTagFilter && !tags.includes(activeTagFilter)) return false;
			if (!q) return true;
			const haystack =
				`${session.title ?? ""} ${session.firstMessage ?? ""} ${session.cwd ?? ""} ${session.id ?? ""} ${tags.join(" ")}`.toLowerCase();
			return haystack.includes(q);
		});
	}, [folderSessions, quickFilter, activeTagFilter, sessionTags]);
	useEffect(() => {
		setSelection(null);
		selectionAnchor.current = null;
		return useSessionFolders.subscribe((next, previous) => {
			if (next.active === previous.active) return;
			setSelection(null);
			selectionAnchor.current = null;
		});
	}, []);
	const prefsHydrated = useSidebarPrefs(s => s.hydrated);
	useEffect(() => {
		if (prefsHydrated) useSidebarPrefs.getState().inheritSessions(heirs);
	}, [heirs, prefsHydrated]);
	const sessionId = useSessionStore(s => s.sessionId);
	const agentTranscripts = useSidebarAgentTranscripts();
	const cwd = useSessionStore(s => s.cwd);
	const isStreaming = useSessionStore(s => s.isStreaming);
	const isCompacting = useSessionStore(s => s.isCompacting);
	// Sidebar signal-light state: a blocking confirmation (plan approval / ask /
	// tool approval) overrides the running signal on both active AND background tabs.
	const awaitingConfirmation = useAwaitingConfirmation();
	const awaitingTabIds = useAwaitingConfirmationTabIds();
	const toggleSidebar = useUiStore(s => s.toggleSidebar);
	const openThemePicker = useUiStore(s => s.openThemePicker);
	const openSessionPicker = useUiStore(s => s.openSessionPicker);
	const pendingSkillReviews = usePendingSkillReviews();
	const pendingTaskReviews = useSchedulerStore(state => state.snapshot?.reviewCount ?? 0);
	const botAttentionCount = useBotAttentionStore(s => s.totalAttention);
	const notificationBadges = useUiStore(state => state.notificationBadges);
	const unreadTaskNotices = useSchedulerUnreadNoticeCount();

	useEffect(() => {
		void window.omp.sidecar
			.defaultWorkspace()
			.then(setDefaultWorkspace)
			.catch(() => {});
	}, []);

	// A child session follows its root's project or projectless group and
	// goes into Archived with an archived ancestor. Archiving a session takes its
	// family along instead of leaving the children behind as top-level rows.
	const parentOf = useMemo(() => sessionParents(allSessions), [allSessions]);
	const familyRoot = useCallback(
		(session: SessionInfo) => {
			let root = session;
			for (let parent = parentOf.get(root.path); parent; parent = parentOf.get(root.path)) {
				// A conversation moved to another project starts a new visible group there.
				if (!isSubagentSession(root) && root.cwd && parent.cwd && root.cwd !== parent.cwd) break;
				root = parent;
			}
			return root;
		},
		[parentOf],
	);
	/** The archived sessions among `session` and its ancestors: what keeps it in Archived. */
	const archivedLine = useCallback(
		(session: SessionInfo) => {
			const line: string[] = [];
			for (let cursor: SessionInfo | undefined = session; cursor; cursor = parentOf.get(cursor.path)) {
				if (archived.has(cursor.path)) line.push(cursor.path);
			}
			return line;
		},
		[archived, parentOf],
	);
	const isArchived = useCallback((session: SessionInfo) => archivedLine(session).length > 0, [archivedLine]);
	// Opening a session undoes an earlier fold of the family that holds it.
	// biome-ignore lint/correctness/useExhaustiveDependencies: a new session on screen is the trigger.
	useEffect(() => {
		setOpenFamilies(prev => Object.fromEntries(Object.entries(prev).filter(([, open]) => open)));
	}, [sessionId]);
	const { projectSessions, projectlessSessions, archivedSessions } = useMemo(() => {
		const projectSessions: SessionInfo[] = [];
		const projectlessSessions: SessionInfo[] = [];
		const archivedSessions: SessionInfo[] = [];
		for (const session of sessions) {
			if (isArchived(session)) {
				archivedSessions.push(session);
				continue;
			}
			const root = familyRoot(session);
			if (root.kind === "chat" || !root.cwd || root.cwd === defaultWorkspace) projectlessSessions.push(session);
			else projectSessions.push(session);
		}
		return {
			projectSessions,
			projectlessSessions,
			archivedSessions: archivedSessions.sort((a, b) => modifiedAt(b) - modifiedAt(a)),
		};
	}, [sessions, defaultWorkspace, familyRoot, isArchived]);

	// Pins remain a priority partition, with project recency inside it.
	const groups = useMemo<WorkspaceGroup[]>(() => {
		const byCwd = new Map<string, SessionInfo[]>();
		for (const session of projectSessions) {
			const groupCwd = familyRoot(session).cwd;
			const list = byCwd.get(groupCwd) ?? [];
			list.push(session);
			byCwd.set(groupCwd, list);
		}
		for (const project of activeFolder === DEFAULT_FOLDER && !isFilteringSessions ? registeredWorkspaces : []) {
			if (project !== defaultWorkspace && !byCwd.has(project)) byCwd.set(project, []);
		}
		const result: WorkspaceGroup[] = [...byCwd.entries()].map(([groupCwd, groupSessions]) => ({
			cwd: groupCwd,
			name: groupAliases[groupCwd] ?? (basename(groupCwd) || groupCwd),
			sessions: [...groupSessions].sort((a, b) => {
				const aPinned = pinnedSessions.includes(a.path) ? 0 : 1;
				const bPinned = pinnedSessions.includes(b.path) ? 0 : 1;
				if (aPinned !== bPinned) return aPinned - bPinned;
				return modifiedAt(b) - modifiedAt(a);
			}),
		}));
		result.sort((a, b) => {
			const aPinned = pinnedGroups.includes(a.cwd) ? 0 : 1;
			const bPinned = pinnedGroups.includes(b.cwd) ? 0 : 1;
			if (aPinned !== bPinned) return aPinned - bPinned;
			// By name the order holds still while you work: opening a session no
			// longer lifts its workspace to the top (#55).
			if (workspaceSort === "name") {
				return workspaceNameCollator.compare(a.name, b.name) || a.cwd.localeCompare(b.cwd);
			}
			const aRecency = Math.max(workspaceLastUsed[a.cwd] ?? 0, ...a.sessions.map(modifiedAt));
			const bRecency = Math.max(workspaceLastUsed[b.cwd] ?? 0, ...b.sessions.map(modifiedAt));
			return bRecency - aRecency;
		});
		return result;
	}, [
		activeFolder,
		defaultWorkspace,
		familyRoot,
		groupAliases,
		isFilteringSessions,
		pinnedGroups,
		projectSessions,
		pinnedSessions,
		registeredWorkspaces,
		workspaceLastUsed,
		workspaceSort,
	]);
	function isCollapsedGroup(groupCwd: string): boolean {
		if (isFilteringSessions) return false;
		if (groupCwd in collapsed) return collapsed[groupCwd] === true;
		if (activeFolder !== DEFAULT_FOLDER) return false;
		// Default: current workspace expanded, others collapsed (Codex-style).
		return groupCwd !== cwd;
	}
	// Counts name the sessions you started; subagent transcripts sit inside them.
	const listedCount = (list: readonly SessionInfo[]) => list.filter(session => !isSubagentSession(session)).length;
	const projectlessCollapsed = collapsed.__projectless__ ?? false;
	const archivedCollapsed = collapsed.__archived__ ?? true;
	const { tabsByPath, tabsById } = useMemo(() => {
		const byPath = new Map<string, (typeof tabs)[number]>();
		const byId = new Map<string, (typeof tabs)[number]>();
		for (const tab of tabs) {
			if (tab.sessionPath && !byPath.has(tab.sessionPath)) byPath.set(tab.sessionPath, tab);
			if (tab.sessionId && !byId.has(tab.sessionId)) byId.set(tab.sessionId, tab);
		}
		return { tabsByPath: byPath, tabsById: byId };
	}, [tabs]);
	// A tab knows its session file from the start; the id comes later, from the sidecar.
	const tabForSession = useCallback(
		(session: SessionInfo) =>
			tabsByPath.get(session.path) ??
			(session.id ? tabsById.get(session.id) : undefined) ??
			(session.id === sessionId ? activeTab : undefined),
		[tabsByPath, tabsById, sessionId, activeTab],
	);
	const pinnedSessionsSet = useMemo(() => new Set(pinnedSessions), [pinnedSessions]);
	// Child sessions nest under the parent named by parentSessionPath. Roots are
	// ordered by the family's newest activity, so a subagent that just ran does
	// not leave its parent behind in the list. A session open in a tab lists its
	// agents live under its row (SidebarAgents), so the transcripts of the
	// agents shown there are not listed a second time. Its other transcripts
	// (agents of earlier turns), forks and continuations still are, and so is a
	// transcript open in a tab of its own.
	const rowsOf = useCallback(
		(list: readonly SessionInfo[]): SessionRowSpec[] => {
			if (list.length === 0) return [];
			const forest = orderSessionForest(buildSessionTree(list), {
				pinned: session => pinnedSessionsSet.has(session.path),
				recency: modifiedAt,
			});
			const byPath = new Map(forest.map(node => [node.session.path, node]));
			const placed = new Set<string>();
			const specs: SessionRowSpec[] = [];
			const childrenCache = new Map<SessionNode, SessionNode[]>();
			const activeCache = new Map<SessionNode, boolean>();
			const listedChildren = (node: SessionNode): SessionNode[] => {
				const hit = childrenCache.get(node);
				if (hit) return hit;
				const tab = tabForSession(node.session);
				if (!tab || !sessionRuntime(tab.id)) {
					childrenCache.set(node, node.children);
					return node.children;
				}
				// Until the agent rows have said which transcripts they show: all of them.
				const shown = agentTranscripts[node.session.path];
				const filtered = node.children.filter(
					child =>
						!isSubagentSession(child.session) ||
						tabForSession(child.session) !== undefined ||
						(shown !== undefined && !shown.has(transcriptKey(child.session.path))),
				);
				childrenCache.set(node, filtered);
				return filtered;
			};
			const holdsActive = (node: SessionNode): boolean => {
				const hit = activeCache.get(node);
				if (hit !== undefined) return hit;
				const active = listedChildren(node).some(child => child.session.id === sessionId || holdsActive(child));
				activeCache.set(node, active);
				return active;
			};
			const familyOpen = (node: SessionNode) => openFamilies[node.session.path] ?? holdsActive(node);
			const appendChildren = (
				node: SessionNode,
				children: readonly SessionNode[],
				depth: number,
				guides: readonly number[],
			) => {
				children.forEach((child, index) => {
					appendNode(child, depth, node.session.path, index < children.length - 1, guides);
				});
			};
			// The pair frame the rows being appended are drawn in.
			let frame: string | undefined;
			const appendNode = (
				node: SessionNode,
				depth: number,
				parentPath: string | undefined,
				moreSiblings: boolean,
				guides: readonly number[],
			) => {
				const children = listedChildren(node);
				const expanded = children.length > 0 && familyOpen(node);
				specs.push({
					session: node.session,
					depth,
					childCount: children.length,
					expanded,
					parentPath,
					moreSiblings,
					guides,
					holdsActive: !expanded && holdsActive(node),
					inPair: false,
					frame,
				});
				if (!expanded) return;
				// Below a child that has a later sibling, that sibling line runs on.
				appendChildren(node, children, depth + 1, depth > 0 && moreSiblings ? [...guides, depth] : guides);
			};
			for (const node of forest) {
				if (placed.has(node.session.path)) continue;
				const pair = sessionPairs.get(node.session.path);
				if (pair && byPath.has(pair.first) && byPath.has(pair.second)) {
					const first = byPath.get(pair.first);
					const second = byPath.get(pair.second);
					if (!first || !second) continue;
					placed.add(pair.first);
					placed.add(pair.second);
					// Each member is followed by its own family, inside the frame.
					frame = pair.key;
					for (const member of [first, second]) {
						const start = specs.length;
						appendNode(member, 0, undefined, false, []);
						const lead = specs[start];
						if (lead) specs[start] = { ...lead, inPair: true, pair };
					}
					frame = undefined;
					continue;
				}
				placed.add(node.session.path);
				appendNode(node, 0, undefined, false, []);
			}
			return specs;
		},
		[pinnedSessionsSet, tabForSession, agentTranscripts, sessionId, openFamilies, sessionPairs],
	);
	const pendingDeleteSessionPath = pendingDelete?.kind === "session" ? pendingDelete.session.path : null;
	const sectionRowsCache = useMemo(() => {
		const map = new Map<string, SessionRowSpec[]>();
		for (const group of groups) {
			map.set(group.cwd, rowsOf(group.sessions));
		}
		map.set("__projectless__", rowsOf(projectlessSessions));
		map.set("__archived__", rowsOf(archivedSessions));
		return map;
	}, [groups, projectlessSessions, archivedSessions, rowsOf]);

	const sectionSlices = useMemo(() => {
		const keepOverflowRowVisible = (spec: SessionRowSpec) =>
			spec.session.id === sessionId ||
			spec.holdsActive ||
			selection?.has(spec.session.path) === true ||
			renamingSessionPath === spec.session.path ||
			pendingDeleteSessionPath === spec.session.path;
		const map = new Map<string, SectionSlice>();
		for (const [sectionId, rows] of sectionRowsCache.entries()) {
			map.set(sectionId, sliceSectionSpecs(rows, keepOverflowRowVisible, expandedSections[sectionId] === true));
		}
		return map;
	}, [sectionRowsCache, sessionId, selection, renamingSessionPath, pendingDeleteSessionPath, expandedSections]);
	const sliceSection = (sectionId: string, list: readonly SessionInfo[]): SectionSlice => {
		const cached = sectionSlices.get(sectionId);
		if (cached) return cached;
		const keepOverflowRowVisible = (spec: SessionRowSpec) =>
			spec.session.id === sessionId ||
			spec.holdsActive ||
			selection?.has(spec.session.path) === true ||
			renamingSessionPath === spec.session.path ||
			pendingDeleteSessionPath === spec.session.path;
		const slice = sliceSectionSpecs(rowsOf(list), keepOverflowRowVisible, expandedSections[sectionId] === true);
		sectionSlices.set(sectionId, slice);
		return slice;
	};

	// Rows in the order they are drawn: what "select all" and a ⇧-click range cover.
	// Within a section a pair's rows are drawn together, and a ⇧-click range follows that.
	const visibleSessions = [
		...groups.flatMap(group => (isCollapsedGroup(group.cwd) ? [] : sliceSection(group.cwd, group.sessions).visible)),
		...(projectlessCollapsed ? [] : sliceSection("__projectless__", projectlessSessions).visible),
		...(archivedCollapsed ? [] : sliceSection("__archived__", archivedSessions).visible),
	].map(spec => spec.session);
	const selectedSessions = selection ? sessions.filter(session => selection.has(session.path)) : [];
	const bulkLabel =
		selectedSessions.length > 0
			? t("sidebar.bulk.count", { count: selectedSessions.length })
			: t("sidebar.bulk.empty");
	const allSelectedArchived = selectedSessions.length > 0 && selectedSessions.every(isArchived);

	const toggleGroup = (groupCwd: string) => {
		setCollapsed(prev => ({ ...prev, [groupCwd]: !isCollapsedGroup(groupCwd) }));
	};
	const sessionTabSignal = (session: SessionInfo) => {
		const tab = tabForSession(session);
		return tab
			? tabSignalPresentation(
					tab,
					session.id === sessionId && (isStreaming || isCompacting),
					awaitingTabIds.has(tab.id),
				)
			: null;
	};
	const isSessionBusy = (session: SessionInfo) => {
		const tab = tabForSession(session);
		if ((session.id === sessionId && awaitingConfirmation) || (tab !== undefined && awaitingTabIds.has(tab.id))) {
			return true;
		}
		const signal = sessionTabSignal(session);
		if (signal) return signal.active;
		if (session.id === sessionId && (isStreaming || isCompacting)) return true;
		return session.status === "pending";
	};

	const openSession = (session: SessionInfo) => {
		useUiStore.getState().returnToConversation();
		// A session open in a tab may be showing one of its agent pages: its row
		// is the way back to the conversation.
		const tab = tabForSession(session);
		if (tab && useAgentPagesStore.getState().shown[tab.id]) {
			useAgentPagesStore.getState().show(tab.id, null);
		}
		if (session.id === sessionId) return;
		void openSessionFromSidebar(session);
	};
	const removeFolderReference = (session: SessionInfo) => {
		useSessionFolders.getState().remove(session.path, activeFolder);
		const tabs = useTabsStore.getState();
		const tab = tabs.tabs.find(entry => tabFolderKey(entry) === session.path);
		void tabs
			.refreshFolderView()
			.then(() => (tab ? tabs.releaseUnreferencedTab(tab.id) : undefined))
			.catch(() => {});
	};
	const startNew = () => {
		useUiStore.getState().returnToConversation();
		void openNewSessionFromSidebar({ kind: "agent", work: true, workCwd: defaultWorkspace ?? undefined });
	};
	const startProjectSession = (projectCwd: string) => {
		useUiStore.getState().returnToConversation();
		void openNewSessionFromSidebar({ cwd: projectCwd });
	};

	// Explicit parallel action: open this session in a NEW window with its own
	// sidecar, leaving the current window's running session untouched.
	const openSessionInNewWindow = async (session: SessionInfo) => {
		let ok = false;
		try {
			ok = await window.omp.sessions.openInNewWindow({ sessionPath: session.path, cwd: session.cwd });
		} catch {
			ok = false;
		}
		if (!ok) {
			toast({ variant: "error", message: t("sidebar.newWindowFailed") });
			return;
		}
		if (session.kind !== "chat") touchWorkspace(session.cwd);
	};

	const startRename = (session: SessionInfo) => {
		renameSettledRef.current = false;
		setRenameDraft(session.title || session.firstMessage || "");
		setRenamingSessionPath(session.path);
		requestAnimationFrame(() => renameRef.current?.select());
	};
	const commitRename = (session: SessionInfo, value = renameDraft) => {
		if (renameSettledRef.current) return;
		renameSettledRef.current = true;
		setRenamingSessionPath(null);
		const name = value.trim();
		if (!name || name === session.title) return;
		void renameSession(session.path, name)
			.then(() => {
				if (useSessionStore.getState().sessionId === session.id) useSessionStore.setState({ sessionName: name });
			})
			.catch(error => toast({ variant: "error", title: t("sidebar.renameFailed"), message: String(error) }));
	};

	// A row's older files go with it: left behind, they would come back as rows.
	const deleteRow = async (session: SessionInfo): Promise<string[]> => {
		if (session.id === sessionId) {
			const response = await dropSessionNow();
			if ((response.data as { cancelled?: boolean } | undefined)?.cancelled) {
				toast({ variant: "info", message: t("drop.cancelled") });
				return [];
			}
		} else await deleteSession(session.path);
		const older = [...heirs].flatMap(([path, heir]) => (heir === session.path ? [path] : []));
		for (const path of older) {
			// eslint-disable-next-line no-await-in-loop -- sequential, keep FS load bounded
			await deleteSession(path);
		}
		return [session.path, ...older];
	};

	const confirmDeleteSession = async (session: SessionInfo) => {
		if (isSessionBusy(session)) {
			toast({ variant: "warning", message: t("sidebar.menu.taskRunning") });
			setPendingDelete(null);
			return;
		}
		setDeleting(true);
		try {
			useSidebarPrefs.getState().forgetSessions(await deleteRow(session));
			setPendingDelete(null);
		} catch (error) {
			toast({ variant: "error", title: t("sidebar.deleteFailed"), message: String(error) });
		} finally {
			setDeleting(false);
		}
	};

	const requestDeleteSession = (session: SessionInfo) => {
		if (deleting) return;
		if (useUiStore.getState().confirmSessionDelete) setPendingDelete({ kind: "session", session });
		else void confirmDeleteSession(session);
	};

	const confirmDeleteGroup = async (group: WorkspaceGroup) => {
		if (group.sessions.some(isSessionBusy)) {
			toast({ variant: "warning", message: t("sidebar.deleteGroupStreaming") });
			setPendingDelete(null);
			return;
		}
		setDeleting(true);
		try {
			// Delete every session file in this workspace, then dismiss the group.
			const deleted: string[] = [];
			for (const session of group.sessions) {
				// eslint-disable-next-line no-await-in-loop -- sequential, keep FS load bounded
				deleted.push(...(await deleteRow(session)));
			}
			useSidebarPrefs.getState().forgetSessions(deleted);
			setPendingDelete(null);
		} catch (error) {
			toast({ variant: "error", title: t("sidebar.deleteFailed"), message: String(error) });
		} finally {
			setDeleting(false);
		}
	};

	// Running sessions are left alone; the rest go one file at a time so the
	// dialog can count them off, and whatever was deleted before a failure stays
	// deleted and leaves the selection.
	const confirmDeleteSelection = async (targets: readonly SessionInfo[]) => {
		const idle = targets.filter(session => !isSessionBusy(session));
		const skipped = targets.length - idle.length;
		const deleted: string[] = [];
		setDeleting(true);
		setDeleteProgress({ done: 0, total: idle.length });
		try {
			for (const [index, session] of idle.entries()) {
				// eslint-disable-next-line no-await-in-loop -- sequential, keep FS load bounded
				deleted.push(...(await deleteRow(session)));
				setDeleteProgress({ done: index + 1, total: idle.length });
			}
			setPendingDelete(null);
			setSelection(null);
			if (skipped > 0) toast({ variant: "warning", message: t("sidebar.bulk.skippedRunning", { count: skipped }) });
		} catch (error) {
			toast({ variant: "error", title: t("sidebar.deleteFailed"), message: String(error) });
			setPendingDelete(null);
			setSelection(current => {
				if (!current) return current;
				const next = new Set(current);
				for (const path of deleted) next.delete(path);
				return next;
			});
		} finally {
			useSidebarPrefs.getState().forgetSessions(deleted);
			setDeleting(false);
			setDeleteProgress(null);
		}
	};

	const startSelection = (paths: readonly string[]) => {
		setSelection(new Set(paths));
		selectionAnchor.current = paths.at(-1) ?? null;
	};
	const endSelection = () => {
		setSelection(null);
		selectionAnchor.current = null;
	};
	// ⌘/Ctrl-click toggles one row, ⇧-click adds the drawn range from the last
	// row clicked; either starts selection mode.
	const clickToSelect = (session: SessionInfo, event: { shiftKey: boolean }) => {
		const next = new Set(selection ?? []);
		const order = visibleSessions.map(item => item.path);
		const from = selectionAnchor.current ? order.indexOf(selectionAnchor.current) : -1;
		const to = order.indexOf(session.path);
		if (event.shiftKey && from >= 0 && to >= 0) {
			for (const path of order.slice(Math.min(from, to), Math.max(from, to) + 1)) next.add(path);
		} else if (next.has(session.path)) {
			next.delete(session.path);
		} else {
			next.add(session.path);
		}
		selectionAnchor.current = session.path;
		setSelection(next);
	};
	const archiveSelection = (archive: boolean) => {
		void useSidebarPrefs
			.getState()
			.setSessionsArchived(
				archive ? selectedSessions.map(session => session.path) : selectedSessions.flatMap(archivedLine),
				archive,
			);
		endSelection();
	};
	// Keys in selection mode, ahead of the window's own handlers (capture), so
	// the Escape that ends a selection never also aborts the running turn:
	// Escape leaves it, and with focus in the sidebar ⌘A selects every row shown
	// and ⌫/Delete asks to delete the selection. A text field, dialog or menu
	// keeps its keys.
	const selecting = selection !== null;
	const selectionKeys = useRef({ selectAll: () => {}, deleteSelected: () => {} });
	selectionKeys.current = {
		selectAll: () => startSelection(visibleSessions.map(session => session.path)),
		deleteSelected: () => {
			if (selectedSessions.length > 0) setPendingDelete({ kind: "selection", sessions: selectedSessions });
		},
	};
	useEffect(() => {
		if (!selecting) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event)) return;
			if (document.querySelector('[role="dialog"], [role="menu"]')) return;
			const target = event.target instanceof HTMLElement ? event.target : null;
			if (target?.closest("input, textarea, [contenteditable='true']")) return;
			const inSidebar = target?.closest(".omp-session-sidebar") != null;
			const command = event.metaKey || event.ctrlKey;
			if (event.key === "Escape") {
				setSelection(null);
				selectionAnchor.current = null;
			} else if (inSidebar && command && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a") {
				selectionKeys.current.selectAll();
			} else if (inSidebar && !command && (event.key === "Backspace" || event.key === "Delete")) {
				selectionKeys.current.deleteSelected();
			} else {
				return;
			}
			event.preventDefault();
			event.stopPropagation();
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [selecting]);

	const rowActionButton =
		"omp-sidebar-action flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]";

	const renderSessionRow = (spec: SessionRowSpec) => {
		// Sessions open in a tab list this turn's agents under them (plan/24 §3.1).
		const tab = tabForSession(spec.session);
		const level = Math.min(spec.depth, 6);
		const layout = {
			offset: level * 14,
			lines: [...spec.guides.map(treeLineX), ...(spec.depth > 0 && spec.moreSiblings ? [treeLineX(level)] : [])],
			trunk: spec.expanded && spec.childCount > 0,
		};
		return (
			<Fragment key={spec.session.path}>
				{tab ? (
					<SessionAgentsScope layout={layout} sessionKey={spec.session.path} tabId={tab.id}>
						{agents => sessionRowElement(spec, agents)}
					</SessionAgentsScope>
				) : (
					sessionRowElement(spec, null)
				)}
				{pendingDelete?.kind === "session" && pendingDelete.session.path === spec.session.path && (
					<InlineConfirm
						title={t("sidebar.deleteConfirm")}
						message={t("sidebar.deleteMessage", {
							name: sessionDisplayTitle(spec.session, t("sidebar.untitled")),
						})}
						busy={deleting}
						onCancel={() => {
							if (!deleting) setPendingDelete(null);
						}}
						onConfirm={() => void confirmDeleteSession(spec.session)}
					/>
				)}
			</Fragment>
		);
	};

	/** One section's rows. Child sessions sit under their parent; a pair's rows share a frame. */
	const renderSessionRows = (sectionId: string, list: readonly SessionInfo[]) => {
		const { visible, hiddenCount, expandable, expanded } = sliceSection(sectionId, list);
		const rows: ReactNode[] = [];
		for (let index = 0; index < visible.length; index++) {
			const spec = visible[index];
			if (!spec) continue;
			if (spec.frame && spec.pair) {
				const framed: SessionRowSpec[] = [];
				while (visible[index]?.frame === spec.frame) framed.push(visible[index++] as SessionRowSpec);
				index--;
				rows.push(
					<div
						key={spec.pair.key}
						data-sidebar-pair
						data-on-screen={spec.pair.onScreen || undefined}
						className="omp-sidebar-pair space-y-px"
					>
						{framed.map(renderSessionRow)}
					</div>,
				);
				continue;
			}
			rows.push(renderSessionRow(spec));
		}
		if (expandable) {
			rows.push(
				<button
					key="__show_toggle__"
					type="button"
					aria-expanded={expanded}
					data-sidebar-show-more={!expanded ? sectionId : undefined}
					data-sidebar-show-less={expanded ? sectionId : undefined}
					onClick={() => setExpandedSections(prev => ({ ...prev, [sectionId]: !expanded }))}
					className="omp-color-fade flex h-[22px] w-full cursor-pointer select-none items-center rounded-md px-2 text-left text-omp-xxs text-[var(--omp-dim)] hover:bg-[var(--omp-sidebar-item-hover)] hover:text-[var(--omp-text)]"
				>
					<span aria-hidden className="mr-1.5 flex w-4 shrink-0 items-center justify-center">
						{expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
					</span>
					<span className="min-w-0 flex-1 truncate">
						{expanded ? t("sidebar.sessions.showLess") : t("sidebar.sessions.showMore", { count: hiddenCount })}
					</span>
				</button>,
			);
		}
		return rows;
	};

	const sessionRowElement = (spec: SessionRowSpec, agents: SidebarAgentsInfo | null) => {
		const session = spec.session;
		const inPairFrame = spec.inPair;
		const active = session.id === sessionId;
		const tab = tabForSession(session);
		const tabSignal = sessionTabSignal(session);
		const waiting = (active && awaitingConfirmation) || (tab !== undefined && awaitingTabIds.has(tab.id));
		const externalRunning = tabSignal === null && isSessionBusy(session);
		const signalActive = waiting || tabSignal?.active === true || externalRunning;
		const signalLabel = waiting
			? t("sidebar.signal.waiting")
			: tabSignal
				? t(tabSignal.labelKey)
				: externalRunning
					? t("sidebar.signal.running")
					: t(STATUS_LABEL_KEY[session.status]);
		const signalColor = waiting
			? "var(--omp-warning)"
			: (tabSignal?.color ?? (externalRunning ? "var(--omp-accent)" : STATUS_COLOR[session.status]));
		const title = sessionDisplayTitle(session, t("sidebar.untitled"));
		const hasActions = !signalActive;
		const renaming = renamingSessionPath === session.path;
		const pinned = pinnedSessions.includes(session.path);
		const recency = modifiedAt(session);
		const selected = selection?.has(session.path) === true;
		const SelectIcon = selected ? SquareCheck : Square;
		// A pair split across sections can't share a frame: its rows carry a mark,
		// and hovering one lights the other.
		const pair = sessionPairs.get(session.path);
		const partnerSession = pair
			? sessions.find(entry => entry.path === (pair.first === session.path ? pair.second : pair.first))
			: undefined;
		const PairIcon = pair?.axis === "rows" ? Rows2 : Columns2;
		// One disclosure per row: this turn's agents of an open tab, the child
		// sessions listed under it, or both. It shows open while either is, and
		// opens or closes both together.
		const agentsOpen = agents?.expanded === true;
		const familyShown = spec.childCount > 0 && spec.expanded;
		const setDisclosure = (open: boolean) => {
			if (agents && agents.expanded !== open) agents.toggle();
			if (spec.childCount > 0) setFamilyOpen(session.path, open);
		};
		const disclosure =
			agents || spec.childCount > 0
				? {
						expanded: agentsOpen || familyShown,
						allOpen: (!agents || agentsOpen) && (spec.childCount === 0 || familyShown),
						count: (agents?.count ?? 0) + spec.childCount,
						working: agents?.working === true,
						set: setDisclosure,
						toggle: () => setDisclosure(!(agentsOpen || familyShown)),
					}
				: null;
		const disclosureLabel = disclosure?.expanded
			? t(agents ? "agents.sidebar.collapse" : "sidebar.subsessions.collapse")
			: t(agents ? "agents.sidebar.expand" : "sidebar.subsessions.expand");
		const pillLabel = !agents
			? t("sidebar.subsessions.count", { count: spec.childCount, plural: spec.childCount === 1 ? "" : "s" })
			: spec.childCount === 0
				? t("agents.sidebar.pill", { count: agents.count })
				: t("sidebar.subsessions.countWithAgents", { count: disclosure?.count ?? 0 });
		const level = Math.min(spec.depth, 6);
		const lineX = treeLineX;
		return (
			<div
				key={session.path}
				role="button"
				draggable={!renaming}
				onDragStart={event => {
					if (folders.length > 0) {
						startFolderDrag(event.dataTransfer, {
							paths: selected ? selectedSessions.map(entry => entry.path) : [session.path],
						});
					}
					if (session.id) startSessionReferenceDrag(event.dataTransfer, session.id);
				}}
				data-pair-key={pair?.key}
				data-pair-hover={(pair && !inPairFrame && hoveredPair === pair.key) || undefined}
				onMouseEnter={pair && !inPairFrame ? () => setHoveredPair(pair.key) : undefined}
				onMouseLeave={pair && !inPairFrame ? () => setHoveredPair(null) : undefined}
				tabIndex={0}
				aria-pressed={selecting ? selected : undefined}
				aria-expanded={disclosure && !selecting ? disclosure.expanded : undefined}
				onClick={event => {
					if (selecting || event.metaKey || event.ctrlKey || (event.shiftKey && selectionAnchor.current)) {
						clickToSelect(session, event);
						return;
					}
					selectionAnchor.current = session.path;
					void openSession(session);
				}}
				onContextMenu={event => setSessionMenu({ anchor: anchorFromEvent(event), session })}
				onKeyDown={event => {
					// Only the row itself: Enter inside a nested control (rename
					// input, action buttons) must not also switch the session.
					if (event.target !== event.currentTarget) return;
					if (disclosure && !selecting && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
						event.preventDefault();
						if (event.key === "ArrowRight" && !disclosure.allOpen) disclosure.set(true);
						if (event.key === "ArrowLeft" && disclosure.expanded) disclosure.set(false);
						return;
					}
					if (selecting && (event.key === "Enter" || event.key === " ")) {
						event.preventDefault();
						clickToSelect(session, event);
					} else if (event.key === "Enter") void openSession(session);
				}}
				data-active={active}
				data-selected={selected || undefined}
				data-glide-target={(active && !selecting && !agents?.pageShown) || undefined}
				data-switch-pending={switchPendingTo === session.id || undefined}
				data-has-actions={hasActions && !selecting}
				data-actions-open={renaming}
				data-session-kind={session.kind ?? "agent"}
				data-session-depth={spec.depth > 0 ? spec.depth : undefined}
				data-session-parent={spec.parentPath}
				style={level > 0 ? { paddingLeft: 8 + level * 14 } : undefined}
				className={cx(
					"omp-sidebar-session-row omp-color-fade group relative flex h-[24px] cursor-pointer items-center rounded-md px-2 select-none",
					selected || (active && !selecting && !agents?.pageShown)
						? "bg-[var(--omp-selected-bg)]"
						: "hover:bg-[var(--omp-sidebar-item-hover)]",
				)}
			>
				{level > 0 && (
					<>
						<span aria-hidden className="omp-sidebar-agent-elbow" style={{ left: lineX(level) }} />
						{spec.moreSiblings && (
							<span aria-hidden className="omp-sidebar-agent-guide" style={{ left: lineX(level) }} />
						)}
						{spec.guides.map(depth => (
							<span
								aria-hidden
								className="omp-sidebar-agent-guide omp-sidebar-agent-guide--full"
								key={depth}
								style={{ left: lineX(depth) }}
							/>
						))}
					</>
				)}
				{/* The status slot lines titles up under the group icon; idle rows leave it empty. */}
				<span data-sidebar-session-icon className="relative mr-2 flex size-4 shrink-0 items-center justify-center">
					{disclosure && !selecting && (
						// The sidebar has no free column for a chevron: the signal slot
						// crossfades to it while the row is hovered or focused (plan/24 §3.1),
						// so titles stay aligned whether or not a row has a family.
						<button
							type="button"
							tabIndex={-1}
							aria-label={disclosureLabel}
							onClick={event => {
								event.stopPropagation();
								disclosure.toggle();
							}}
							className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded text-[var(--omp-dim)] opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-visible:pointer-events-auto group-focus-visible:opacity-100 hover:text-[var(--omp-text)]"
						>
							{disclosure.expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
						</button>
					)}
					{selecting ? (
						<SelectIcon
							size={14}
							strokeWidth={1.75}
							className={selected ? "text-[var(--omp-accent)]" : "text-[var(--omp-dim)]"}
						/>
					) : (
						<span
							role="img"
							aria-label={signalLabel}
							title={signalLabel}
							className={cx(
								"omp-signal-light",
								signalActive && "omp-signal-light--active",
								disclosure && "transition-opacity group-hover:opacity-0 group-focus-visible:opacity-0",
							)}
							data-idle={
								// Past sessions that simply finished carry no signal; unread
								// completions (an open tab) and anything live or failed do.
								(!signalActive &&
									(signalColor === "var(--omp-dim)" ||
										(tabSignal === null && session.status === "complete"))) ||
								undefined
							}
							style={{ color: signalColor }}
						/>
					)}
				</span>
				{pinned && (
					<Pin size={11} className="mr-1.5 shrink-0 text-[var(--omp-dim)]" aria-label={t("sidebar.pinned")} />
				)}
				{pair && !inPairFrame && (
					<PairIcon
						size={11}
						className={cx(
							"mr-1.5 shrink-0",
							pair.onScreen ? "text-[var(--omp-accent)]" : "text-[var(--omp-dim)]",
						)}
						aria-label={t("sidebar.pairedWith", {
							title: partnerSession ? sessionDisplayTitle(partnerSession, t("sidebar.untitled")) : "",
						})}
					/>
				)}
				{renaming ? (
					<input
						ref={renameRef}
						value={renameDraft}
						onChange={event => setRenameDraft(event.target.value)}
						onBlur={event => commitRename(session, event.currentTarget.value)}
						onKeyDown={event => {
							if (isImeKeyEvent(event)) return;
							if (event.key === "Enter") commitRename(session, event.currentTarget.value);
							onEscape(event, () => {
								renameSettledRef.current = true;
								setRenamingSessionPath(null);
							});
						}}
						onClick={event => event.stopPropagation()}
						className="min-w-0 flex-1 basis-0 rounded-md border border-[var(--omp-input-focus-border)] bg-[var(--omp-input-bg)] px-1.5 py-0.5 text-omp-xs text-[var(--omp-text)] outline-none"
					/>
				) : (
					<SidebarRowTitle
						className={cx(
							"text-omp-xs leading-4",
							active ? "text-[var(--omp-text)]" : "text-[var(--omp-text-secondary)]",
						)}
						prefix={session.subagent ? subagentHandlePrefix(session.subagentHandle, title) : null}
						title={title}
					/>
				)}
				{!renaming &&
					spec.depth > 0 &&
					!session.subagent &&
					session.forkTrigger &&
					!(sidebarSessionModel && session.model) && (
						<span
							data-fork-trigger={session.forkTrigger}
							title={t(`sessionFork.trigger.${session.forkTrigger}`)}
							className="ml-1 max-w-[60px] shrink-0 truncate rounded border border-(--omp-border-muted) px-1 py-0.25 text-omp-xxs font-medium leading-tight text-(--omp-dim)"
						>
							{t(`sessionFork.trigger.${session.forkTrigger}`)}
						</span>
					)}
				{!renaming && (sessionTags[session.path]?.length ?? 0) > 0 && (
					<span className="ml-1 flex shrink-0 items-center gap-0.5">
						{(sessionTags[session.path] ?? []).slice(0, 2).map(tag => (
							<button
								key={tag}
								type="button"
								tabIndex={-1}
								onClick={event => {
									event.stopPropagation();
									setActiveTagFilter(current => (current === tag ? null : tag));
								}}
								title={t("sidebar.tags.filterBy", { tag })}
								className="max-w-[54px] truncate rounded-full px-1.5 py-0.25 text-omp-xxs leading-tight font-medium text-white"
								style={{ backgroundColor: `hsl(${avatarHue(tag)} 50% 42%)` }}
							>
								{tag}
							</button>
						))}
					</span>
				)}
				{!renaming && sidebarSessionModel && session.model && (
					<span
						className="omp-session-model-badge ml-1.5 max-w-[84px] shrink-0"
						title={t("sidebar.lastModel", { model: session.model })}
					>
						{shortModelId(session.model)}
					</span>
				)}
				{disclosure && !disclosure.expanded && !renaming && (
					<button
						type="button"
						tabIndex={-1}
						aria-label={pillLabel}
						title={pillLabel}
						onClick={event => {
							event.stopPropagation();
							disclosure.toggle();
						}}
						data-holds-active={spec.holdsActive || undefined}
						className="omp-sidebar-agent-pill ml-1.5 shrink-0 hover:text-[var(--omp-text)]"
					>
						{disclosure.working && (
							<span aria-hidden className="h-[5px] w-[5px] rounded-full bg-[var(--omp-accent)]" />
						)}
						{disclosure.count}
					</button>
				)}
				{!renaming && recency > 0 && (
					<span className="omp-sidebar-time ml-1.5 shrink-0 text-omp-xxs tabular-nums text-[var(--omp-dim)]">
						{formatTimeAgo(new Date(recency).toISOString(), { compact: true })}
					</span>
				)}
				<span
					hidden={selecting}
					className="omp-sidebar-session-actions flex shrink-0 items-center justify-end gap-0.5"
					onClick={event => event.stopPropagation()}
				>
					{!signalActive && !renaming && (
						<button
							type="button"
							title={t("sidebar.rename")}
							aria-label={t("sidebar.rename")}
							onClick={() => startRename(session)}
							className={rowActionButton}
						>
							<Pencil size={12} />
						</button>
					)}
					{!signalActive && !renaming && (
						<button
							className={cx(
								rowActionButton,
								"hover:!bg-[var(--omp-tool-error-bg)] hover:!text-[var(--omp-error)]",
							)}
							onClick={() => requestDeleteSession(session)}
							title={t("sidebar.delete")}
							type="button"
							aria-label={t("sidebar.delete")}
						>
							<Trash2 size={12} />
						</button>
					)}
				</span>
			</div>
		);
	};

	/** One collapsible group header with optional project actions. */
	const renderGroupHeader = ({
		id,
		name,
		count,
		icon: Icon,
		collapsedState,
		onToggle,
		pinned,
		actions,
		onContextMenu,
		current,
	}: {
		id: string;
		name: string;
		count: number;
		icon: LucideIcon;
		collapsedState: boolean;
		onToggle: () => void;
		pinned?: boolean;
		actions?: ReactNode;
		onContextMenu?: (event: ReactMouseEvent) => void;
		current?: boolean;
	}) => (
		<div
			data-workspace-group={id.startsWith("__") ? undefined : id}
			onContextMenu={onContextMenu}
			className={cx(
				"omp-sidebar-workspace-row omp-color-fade group/header flex h-[24px] w-full items-center rounded-md px-2 text-omp-xs",
				current ? "text-[var(--omp-text)]" : "text-[var(--omp-muted)] hover:text-[var(--omp-text)]",
				"hover:bg-[var(--omp-sidebar-item-hover)]",
			)}
		>
			<button
				type="button"
				onClick={onToggle}
				aria-expanded={!collapsedState}
				className="flex min-w-0 flex-1 items-center text-left"
			>
				<span className="omp-sidebar-group-icon relative mr-1.5 flex size-4 shrink-0 items-center justify-center">
					<Icon
						aria-hidden="true"
						data-sidebar-workspace-icon={id.startsWith("__") ? undefined : true}
						size={13}
						strokeWidth={1.75}
					/>
					<ChevronRight
						aria-hidden="true"
						size={12}
						className={cx("omp-disclosure-chevron absolute", !collapsedState && "rotate-90")}
					/>
				</span>
				{pinned && (
					<Pin size={10} className="mr-1 shrink-0 text-[var(--omp-dim)]" aria-label={t("sidebar.pinned")} />
				)}
				<SidebarRowTitle className="text-left font-medium" title={name} />
			</button>
			<span className="omp-sidebar-group-count ml-1.5 shrink-0 text-omp-xxs tabular-nums text-[var(--omp-dim)]">
				{count}
			</span>
			{actions && (
				<span className="ml-1 flex shrink-0 items-center gap-0.5" onClick={event => event.stopPropagation()}>
					{actions}
				</span>
			)}
		</div>
	);

	interface NavigationItem {
		id: string;
		page?: WorkspacePageId;
		icon: LucideIcon | ComponentType<{ className?: string; size?: number; strokeWidth?: number }>;
		label: string;
		title?: string;
		shortcut?: string;
		/** Count of things waiting for the person (e.g. learned skills to review). */
		badge?: number;
		/** Something finished that the user has not looked at yet: a red dot. */
		unread?: boolean;
		onClick: () => void;
	}
	// Session work stays one click away; app-wide tools live in the More menu
	// and remain reachable from the Command Center. Users can drag or pin items
	// between the two groups (#67).
	const allNavigation: NavigationItem[] = [
		{
			id: "commands",
			icon: Command,
			label: t("titlebar.commands"),
			shortcut: primaryShortcut("palette"),
			title: t("titlebar.commandsHint", { shortcut: paletteShortcut }),
			onClick: () => useUiStore.getState().openCommandPalette(),
		},
		{
			id: "search",
			icon: TextSearch,
			label: t("titlebar.search"),
			title: t("titlebar.searchHint"),
			shortcut: primaryShortcut("search.conversations"),
			onClick: () => useUiStore.getState().openConversationSearch(),
		},
		{
			id: "agents",
			page: "agentHubOpen",
			icon: Bot,
			label: t("titlebar.agentHub"),
			shortcut: primaryShortcut("agents.hub"),
			onClick: () => useUiStore.getState().openAgentHub(),
		},
		{
			id: "bots",
			icon: BotBrandLogo,
			label: t("bots.title"),
			title: botAttentionCount > 0 ? t("bots.unreadHint", { count: botAttentionCount }) : t("bots.subtitle"),
			badge: notificationBadges ? botAttentionCount : 0,
			onClick: () => useUiStore.getState().openBots(),
		},
		{
			id: "memory",
			page: "memoryOpen",
			icon: Brain,
			label: t("titlebar.memory"),
			title:
				pendingSkillReviews > 0
					? t("titlebar.memoryReview", {
							count: pendingSkillReviews,
							plural: pendingSkillReviews === 1 ? "" : "s",
						})
					: undefined,
			shortcut: primaryShortcut("memory.open"),
			badge: pendingSkillReviews,
			onClick: () => useUiStore.getState().openMemory(pendingSkillReviews > 0 ? "skills" : undefined),
		},
		{
			id: "plugins",
			page: "pluginsOpen",
			icon: Puzzle,
			label: t("titlebar.plugins"),
			onClick: () => useUiStore.getState().openPlugins(),
		},
		{
			id: "pull-requests",
			page: "prCenterOpen",
			icon: GitPullRequest,
			label: t("titlebar.prCenter"),
			shortcut: primaryShortcut("pr.center"),
			onClick: () => useUiStore.getState().openPrCenter(),
		},
		{
			id: "scheduled-tasks",
			page: "tasks",
			icon: CalendarClock,
			label: t("tasks.title"),
			title: pendingTaskReviews > 0 ? t("tasks.sidebar.review", { count: pendingTaskReviews }) : undefined,
			badge: pendingTaskReviews,
			unread: notificationBadges && unreadTaskNotices > 0,
			onClick: () => useSchedulerStore.getState().openTasks(pendingTaskReviews > 0 ? { view: "review" } : undefined),
		},
		{
			id: "capabilities",
			page: "toolsOpen",
			icon: Wrench,
			label: t("toolsHub.title"),
			title: t("toolsHub.subtitle"),
			onClick: () => useUiStore.getState().openTools(),
		},
		{
			id: "providers",
			page: "providersOpen",
			icon: Plug,
			label: t("titlebar.providers"),
			onClick: () => useUiStore.getState().openProviders(),
		},
		{
			id: "usage",
			page: "usageOpen",
			icon: Coins,
			label: t("titlebar.usage"),
			onClick: () => useUiStore.getState().openUsage(),
		},
		{
			id: "stats",
			page: "statsDashboardOpen",
			icon: BarChart3,
			label: t("titlebar.stats"),
			onClick: () => useUiStore.getState().openStatsDashboard(),
		},
		{
			id: "hotkeys",
			page: "hotkeysOpen",
			icon: Keyboard,
			label: t("titlebar.hotkeys"),
			shortcut: primaryShortcut("hotkeys"),
			onClick: () => useUiStore.getState().openHotkeys(),
		},
		{
			id: "feedback",
			icon: MessageSquareWarning,
			label: t("titlebar.feedback"),
			title: t("titlebar.feedbackHint"),
			onClick: () => useUiStore.getState().openFeedback(),
		},
	];
	const validNavIds = new Set(allNavigation.map(item => item.id));
	const { primary: primaryNavigation, secondary: secondaryNavigation } = resolveSidebarNavigation(
		allNavigation,
		pinnedNavIds,
	);
	const navDragMime = "application/x-omp-nav-item";
	const startNavDrag = (id: string, event: ReactDragEvent) => {
		setDraggingNavId(id);
		event.dataTransfer.setData(navDragMime, id);
		event.dataTransfer.effectAllowed = "move";
	};
	const readDraggedNavId = (event: ReactDragEvent): string | null =>
		draggingNavId ?? (event.dataTransfer.getData(navDragMime) || null);
	const finishNavDrag = () => {
		setDraggingNavId(null);
		setNavDropTarget(null);
	};
	const navDropSide = (event: ReactDragEvent): NavDropPlacement => {
		const rect = event.currentTarget.getBoundingClientRect();
		return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
	};
	const isNoOpNavDrop = (
		draggedId: string,
		target: { kind: "item"; id: string; side: NavDropPlacement } | { kind: "end" } | { kind: "more" },
	): boolean => {
		const dragIndex = primaryNavigation.findIndex(entry => entry.id === draggedId);
		if (target.kind === "more") return dragIndex < 0;
		if (target.kind === "end") return dragIndex >= 0 && dragIndex === primaryNavigation.length - 1;
		if (target.id === draggedId) return true;
		if (dragIndex < 0) return false;
		const targetIndex = primaryNavigation.findIndex(entry => entry.id === target.id);
		if (targetIndex < 0) return false;
		return (
			(target.side === "after" && targetIndex === dragIndex - 1) ||
			(target.side === "before" && targetIndex === dragIndex + 1)
		);
	};
	const dropOnPrimaryNav = (event: ReactDragEvent, targetId?: string, placement?: NavDropPlacement) => {
		const id = readDraggedNavId(event);
		if (!id || !validNavIds.has(id)) return;
		event.preventDefault();
		event.stopPropagation();
		const target =
			targetId !== undefined
				? ({ kind: "item", id: targetId, side: placement ?? "before" } as const)
				: ({ kind: "end" } as const);
		if (!isNoOpNavDrop(id, target)) {
			void setPinnedNavIds(pinNavItemId(pinnedNavIds, id, validNavIds, targetId, placement));
		}
		setMoreMenu(null);
		finishNavDrag();
	};
	const dropOnMoreNav = (event: ReactDragEvent) => {
		const id = readDraggedNavId(event);
		if (!id || !validNavIds.has(id)) return;
		event.preventDefault();
		event.stopPropagation();
		if (!isNoOpNavDrop(id, { kind: "more" })) {
			void setPinnedNavIds(unpinNavItemId(pinnedNavIds, id, validNavIds));
		}
		finishNavDrag();
	};
	const navigationRow =
		"omp-pressable group/nav relative flex h-[25px] w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-omp-xs text-[var(--omp-text-secondary)] hover:bg-[var(--omp-sidebar-item-hover)] hover:text-[var(--omp-text)]";
	const renderNavigationItem = (item: NavigationItem) => {
		const Icon = item.icon;
		const selected = item.page !== undefined && item.page === workspacePage;
		const dropSide =
			draggingNavId !== null && navDropTarget?.kind === "item" && navDropTarget.id === item.id
				? navDropTarget.side
				: undefined;
		return (
			<button
				aria-current={selected ? "page" : undefined}
				key={item.id}
				type="button"
				draggable
				onDragStart={event => startNavDrag(item.id, event)}
				onDragOver={event => {
					if (!draggingNavId) return;
					event.preventDefault();
					event.stopPropagation();
					event.dataTransfer.dropEffect = "move";
					const side = navDropSide(event);
					const next = { kind: "item", id: item.id, side } as const;
					setNavDropTarget(isNoOpNavDrop(draggingNavId, next) ? null : next);
				}}
				onDragLeave={event => {
					if (event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) return;
					setNavDropTarget(current => (current?.kind === "item" && current.id === item.id ? null : current));
				}}
				onDrop={event => dropOnPrimaryNav(event, item.id, navDropSide(event))}
				onDragEnd={finishNavDrag}
				onContextMenu={event => {
					event.preventDefault();
					event.stopPropagation();
					setNavMenu({ itemId: item.id, anchor: { x: event.clientX, y: event.clientY } });
				}}
				onClick={item.onClick}
				data-nav-item={item.id}
				data-nav-drop={dropSide}
				data-command-center-entry={item.id === "commands" ? true : undefined}
				title={item.title}
				className={cx(
					navigationRow,
					selected && "bg-(--omp-sidebar-item-hover) font-medium",
					draggingNavId === item.id && "opacity-50",
				)}
			>
				<Icon aria-hidden="true" className="shrink-0 text-[var(--omp-muted)]" size={14} strokeWidth={1.75} />
				<span className="min-w-0 flex-1 truncate">{item.label}</span>
				{item.unread && (
					<span
						role="img"
						aria-label={t("notices.unread", { count: unreadTaskNotices })}
						data-nav-unread=""
						className="size-1.5 shrink-0 rounded-full bg-(--omp-error)"
					/>
				)}
				{item.badge ? (
					<span className="shrink-0 rounded-full bg-(--omp-accent-dim) px-1.5 text-omp-xxs font-medium tabular-nums text-(--omp-accent)">
						{item.badge}
					</span>
				) : null}
				{!item.badge && item.shortcut && (
					<span className="shrink-0 whitespace-nowrap text-omp-xxs tracking-wide text-[var(--omp-dim)] opacity-0 transition-opacity group-hover/nav:opacity-100 group-focus-visible/nav:opacity-100">
						{item.shortcut}
					</span>
				)}
			</button>
		);
	};

	const utilityButton =
		"omp-pressable flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]";
	return (
		<>
			<aside
				className="omp-session-sidebar relative flex h-full shrink-0 flex-col border-r border-[var(--omp-border-muted)] bg-[var(--omp-sidebar-bg)]"
				style={{ width: visibleSidebarWidth }}
			>
				<div className="omp-sidebar-caption drag-region flex shrink-0 items-center justify-end pr-2">
					<button
						type="button"
						aria-label={t("titlebar.toggleSidebar")}
						onClick={toggleSidebar}
						title={t("titlebar.toggleSidebar")}
						className="no-drag omp-pressable flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
					>
						<PanelLeft size={14} />
					</button>
				</div>
				{/* Primary action + navigation. */}
				<div className="shrink-0 px-2 pt-0.5 pb-1.5" data-sidebar-navigation>
					<div className="mb-0.5 flex items-center gap-1">
						<button
							type="button"
							data-sidebar-new-agent
							onClick={startNew}
							className="omp-pressable group/nav flex h-[25px] min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-omp-xs font-medium text-[var(--omp-text)] hover:bg-[var(--omp-sidebar-item-hover)]"
						>
							<SquarePen aria-hidden="true" size={14} strokeWidth={1.75} className="shrink-0" />
							<span className="min-w-0 flex-1 truncate">{t("sidebar.newSession")}</span>
						</button>
						<button
							type="button"
							onClick={openSessionPicker}
							title={t("sidebar.search")}
							aria-label={t("sidebar.search")}
							className="omp-pressable flex h-[25px] w-[25px] shrink-0 items-center justify-center rounded-md text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
						>
							<Search aria-hidden="true" size={13} />
						</button>
					</div>
					<div
						className={cx(
							"space-y-0 rounded-md transition-colors",
							draggingNavId !== null &&
								navDropTarget?.kind === "end" &&
								"bg-(--omp-accent-dim)/30 ring-1 ring-(--omp-accent)",
						)}
						data-sidebar-primary-nav=""
						onDragOver={event => {
							if (!draggingNavId) return;
							event.preventDefault();
							event.dataTransfer.dropEffect = "move";
							setNavDropTarget(isNoOpNavDrop(draggingNavId, { kind: "end" }) ? null : { kind: "end" });
						}}
						onDragLeave={event => {
							if (event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) return;
							setNavDropTarget(current =>
								current?.kind === "item" || current?.kind === "end" ? null : current,
							);
						}}
						onDrop={event => dropOnPrimaryNav(event)}
					>
						{primaryNavigation.map(renderNavigationItem)}
					</div>
					{(secondaryNavigation.length > 0 || draggingNavId !== null) && (
						<button
							ref={moreButtonRef}
							type="button"
							aria-haspopup="menu"
							aria-expanded={moreMenu !== null}
							aria-label={t("sidebar.navigation.expand")}
							title={t("sidebar.navigation.expand")}
							onClick={event => {
								if (secondaryNavigation.length === 0) return;
								const rect = event.currentTarget.getBoundingClientRect();
								setMoreMenu(current =>
									current
										? null
										: {
												x: Number.isFinite(rect.left) ? rect.left : 8,
												y: (Number.isFinite(rect.bottom) ? rect.bottom : 200) + 4,
											},
								);
							}}
							onDragOver={event => {
								if (!draggingNavId) return;
								event.preventDefault();
								event.dataTransfer.dropEffect = "move";
								setNavDropTarget(isNoOpNavDrop(draggingNavId, { kind: "more" }) ? null : { kind: "more" });
							}}
							onDragLeave={event => {
								if (event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) return;
								setNavDropTarget(current => (current?.kind === "more" ? null : current));
							}}
							onDrop={dropOnMoreNav}
							className={cx(
								navigationRow,
								(moreMenu ||
									secondaryNavigation.some(item => item.page !== undefined && item.page === workspacePage)) &&
									"bg-[var(--omp-sidebar-item-hover)] text-[var(--omp-text)]",
								draggingNavId !== null &&
									navDropTarget?.kind === "more" &&
									"ring-2 ring-inset ring-(--omp-accent)",
							)}
						>
							<MoreHorizontal
								aria-hidden="true"
								className="shrink-0 text-[var(--omp-muted)]"
								size={14}
								strokeWidth={1.75}
							/>
							<span className="min-w-0 flex-1 truncate">{t("sidebar.navigation.more")}</span>
						</button>
					)}
				</div>

				<SessionFolderTree />
				<div className="flex h-6 shrink-0 items-center ps-3.5 pe-2">
					<span className="min-w-0 flex-1 truncate text-omp-xxs font-medium text-[var(--omp-dim)]">
						{t("sidebar.projects")}
					</span>
					<button
						type="button"
						aria-label={t("workspaces.add")}
						title={t("workspaces.add")}
						onClick={() =>
							void pickWorkspaceDirectory()
								.then(path => (path ? useSidebarPrefs.getState().addWorkspace(path) : undefined))
								.catch(error =>
									toast({
										variant: "error",
										title: t("titlebar.openProjectFailed"),
										message: String(error),
									}),
								)
						}
						className={rowActionButton}
					>
						<FolderPlus aria-hidden="true" size={12} />
					</button>
					<button
						type="button"
						onClick={() => void setWorkspaceSort(workspaceSort === "name" ? "recent" : "name")}
						title={t(workspaceSort === "name" ? "sidebar.sort.byNameHint" : "sidebar.sort.byRecentHint")}
						aria-label={t(workspaceSort === "name" ? "sidebar.sort.byNameHint" : "sidebar.sort.byRecentHint")}
						data-workspace-sort={workspaceSort}
						className="omp-pressable flex h-5 w-5 items-center justify-center rounded-md text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
					>
						{workspaceSort === "name" ? (
							<ArrowDownAZ aria-hidden="true" size={12} />
						) : (
							<ClockArrowDown aria-hidden="true" size={12} />
						)}
					</button>
					<button
						type="button"
						data-sidebar-select
						aria-label={t("sidebar.bulk.select")}
						aria-pressed={selecting}
						onClick={() => (selecting ? endSelection() : startSelection([]))}
						title={formatPlatformShortcutText(t("sidebar.bulk.selectHint"))}
						className={cx(
							"omp-pressable flex size-5 shrink-0 items-center justify-center rounded-md",
							selecting
								? "bg-[var(--omp-selected-bg)] text-[var(--omp-text)]"
								: "text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]",
						)}
					>
						<ListChecks aria-hidden="true" size={12} />
					</button>
				</div>

				<div className="shrink-0 space-y-1 px-2 pb-1">
					<div className="flex h-[24px] items-center gap-1.5 rounded-md border border-[var(--omp-border-muted)] px-2 focus-within:border-[var(--omp-accent)]">
						<Search aria-hidden="true" size={11} className="shrink-0 text-[var(--omp-dim)]" />
						<input
							aria-label={t("sidebar.filterPlaceholder")}
							className="min-w-0 flex-1 bg-transparent text-omp-xxs text-[var(--omp-text)] outline-none placeholder:text-[var(--omp-dim)]"
							onChange={e => setQuickFilter(e.target.value)}
							onKeyDown={e => {
								if (quickFilter) onEscape(e, () => setQuickFilter(""));
							}}
							placeholder={t("sidebar.filterPlaceholder")}
							type="text"
							value={quickFilter}
						/>
						{(quickFilter || activeTagFilter) && (
							<button
								aria-label={t("sidebar.filterClear")}
								className="shrink-0 text-[var(--omp-dim)] hover:text-[var(--omp-text)]"
								onClick={() => {
									setQuickFilter("");
									setActiveTagFilter(null);
								}}
								type="button"
							>
								<X size={11} />
							</button>
						)}
					</div>
					{allAssignedTags.length > 0 && (
						<div className="flex flex-wrap items-center gap-1">
							{allAssignedTags.map(tag => {
								const activeTag = activeTagFilter === tag;
								return (
									<button
										key={tag}
										type="button"
										onClick={() => setActiveTagFilter(current => (current === tag ? null : tag))}
										className={cx(
											"inline-flex items-center gap-1 rounded-full border px-1.5 py-0.25 text-omp-xxs font-medium transition-colors",
											activeTag
												? "border-transparent text-white"
												: "border-[var(--omp-border-muted)] text-[var(--omp-muted)] hover:border-[var(--omp-border)] hover:text-[var(--omp-text)]",
										)}
										style={activeTag ? { backgroundColor: `hsl(${avatarHue(tag)} 50% 42%)` } : undefined}
									>
										<span
											aria-hidden="true"
											className="size-1.5 rounded-full"
											style={{ backgroundColor: activeTag ? "white" : `hsl(${avatarHue(tag)} 55% 48%)` }}
										/>
										<span>{tag}</span>
									</button>
								);
							})}
						</div>
					)}
				</div>

				<div className="omp-sidebar-list relative min-h-0 flex-1 overflow-y-auto px-2 pb-1.5 [overflow-anchor:none]">
					<Glide activeKey={sessionId ?? null} selector="[data-glide-target]" variant="pill" />
					{listError && sessions.length > 0 && (
						<p role="alert" className="mx-2 mb-1 break-words text-omp-xs text-[var(--omp-error)]">
							{t("sidebar.stale")}: {listError}
						</p>
					)}
					{isLoading && sessions.length === 0 && (
						<div className="space-y-1 px-2 py-1" aria-label={t("sidebar.loading")}>
							{[72, 56, 64].map(width => (
								<div key={width} className="omp-skeleton h-[22px] rounded-md" style={{ width: `${width}%` }} />
							))}
						</div>
					)}
					{listError && sessions.length === 0 && (
						<div className="mx-1 mt-2 flex flex-col items-center gap-2 px-4 py-6 text-center">
							<div className="text-omp-md font-medium text-[var(--omp-error)]">{t("sidebar.loadFailed")}</div>
							<div className="break-words text-omp-xs text-[var(--omp-muted)]">{listError}</div>
							<Button icon={<RefreshCw size={12} />} onClick={() => refresh(true)} size="sm" variant="secondary">
								{t("common.retry")}
							</Button>
						</div>
					)}
					{!isLoading && !listError && groups.length === 0 && projectlessSessions.length === 0 && (
						<div className="omp-sidebar-empty px-2 py-2 text-omp-sm leading-relaxed text-[var(--omp-dim)]">
							{t("sidebar.emptySessions")}
						</div>
					)}
					{groups.map(group => {
						const groupCollapsed = isCollapsedGroup(group.cwd);
						const menuOpen = groupMenu?.group.cwd === group.cwd;
						const newSessionLabel = t("sidebar.newSessionInProject", { name: group.name });
						return (
							<div key={group.cwd} className="mb-0.5">
								{renderGroupHeader({
									id: group.cwd,
									name: group.name,
									count: listedCount(group.sessions),
									icon: Folder,
									collapsedState: groupCollapsed,
									onToggle: () => {
										if (group.sessions.length > 0) toggleGroup(group.cwd);
										else startProjectSession(group.cwd);
									},
									pinned: pinnedGroups.includes(group.cwd),
									current: group.cwd === cwd,
									onContextMenu: event => setGroupMenu({ anchor: anchorFromEvent(event), group }),
									actions: (
										<>
											<button
												type="button"
												title={newSessionLabel}
												aria-label={newSessionLabel}
												className={rowActionButton}
												onClick={() => startProjectSession(group.cwd)}
											>
												<Plus aria-hidden="true" size={12} />
											</button>
											<button
												type="button"
												title={t("sidebar.groupMenu")}
												aria-label={t("sidebar.groupMenu")}
												aria-haspopup="menu"
												aria-expanded={menuOpen}
												className={rowActionButton}
												onClick={event => {
													const rect = event.currentTarget.getBoundingClientRect();
													setGroupMenu(
														menuOpen
															? null
															: {
																	anchor: { x: rect.left, y: rect.bottom + 4 },
																	group,
																	trigger: event.currentTarget,
																},
													);
												}}
											>
												<MoreHorizontal aria-hidden="true" size={12} />
											</button>
										</>
									),
								})}
								{/* Collapsed groups render nothing: a long-lived install with
								    hundreds of sessions must not build the full DOM per
								    debounced refresh just to hide it. */}
								{!groupCollapsed && (
									<div className="omp-sidebar-group" data-session-group={group.cwd} data-state="expanded">
										<div className="omp-sidebar-group-content space-y-0">
											{renderSessionRows(group.cwd, group.sessions)}
										</div>
									</div>
								)}
							</div>
						);
					})}
					{projectlessSessions.length > 0 && (
						<div className="mb-0.5" data-projectless-section>
							{renderGroupHeader({
								id: "__projectless__",
								name: t("sidebar.recent"),
								count: listedCount(projectlessSessions),
								icon: MessageCircle,
								collapsedState: projectlessCollapsed,
								onToggle: () => setCollapsed(prev => ({ ...prev, __projectless__: !projectlessCollapsed })),
							})}
							{!projectlessCollapsed && (
								<div className="omp-sidebar-group" data-session-group="__projectless__" data-state="expanded">
									<div className="omp-sidebar-group-content space-y-0">
										{renderSessionRows("__projectless__", projectlessSessions)}
									</div>
								</div>
							)}
						</div>
					)}
					{archivedSessions.length > 0 && (
						<div className="mt-1 mb-0.5" data-archived-section>
							{renderGroupHeader({
								id: "__archived__",
								name: t("sidebar.archived"),
								count: listedCount(archivedSessions),
								icon: Archive,
								collapsedState: archivedCollapsed,
								onToggle: () => setCollapsed(prev => ({ ...prev, __archived__: !archivedCollapsed })),
							})}
							{!archivedCollapsed && (
								<div className="omp-sidebar-group" data-session-group="__archived__" data-state="expanded">
									<div className="omp-sidebar-group-content space-y-0">
										{renderSessionRows("__archived__", archivedSessions)}
									</div>
								</div>
							)}
						</div>
					)}
				</div>

				{/* Bulk actions for the selected rows. */}
				{selecting && (
					<div
						role="toolbar"
						aria-label={t("sidebar.bulk.label")}
						data-sidebar-bulk
						className="flex h-10 shrink-0 items-center gap-0.5 border-t border-[var(--omp-border-muted)] px-2"
					>
						{/* A narrow rail keeps the number and leaves the words to the tooltip. */}
						{visibleSidebarWidth < 220 ? (
							<span aria-live="polite" aria-label={bulkLabel} title={bulkLabel} className="min-w-0 flex-1 px-1">
								<span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-(--omp-accent-dim) px-1.5 text-omp-xs font-medium tabular-nums text-(--omp-accent)">
									{selectedSessions.length}
								</span>
							</span>
						) : (
							<span
								aria-live="polite"
								className="min-w-0 flex-1 truncate px-1 text-omp-sm text-[var(--omp-text-secondary)]"
							>
								{bulkLabel}
							</span>
						)}
						<button
							type="button"
							onClick={() => startSelection(visibleSessions.map(session => session.path))}
							disabled={visibleSessions.length === 0}
							title={t("sidebar.bulk.selectAll")}
							aria-label={t("sidebar.bulk.selectAll")}
							className={cx(utilityButton, "disabled:pointer-events-none disabled:opacity-40")}
						>
							<CheckCheck size={15} strokeWidth={1.75} />
						</button>
						<button
							type="button"
							title={t("folders.add")}
							aria-label={t("folders.add")}
							onClick={event => {
								const rect = event.currentTarget.getBoundingClientRect();
								setAddToFolders({
									anchor: { x: rect.left, y: rect.bottom + 3 },
									source: { paths: selectedSessions.map(session => session.path) },
								});
							}}
							disabled={selectedSessions.length === 0}
							className={cx(utilityButton, "disabled:pointer-events-none disabled:opacity-40")}
						>
							<FolderPlus size={15} strokeWidth={1.75} />
						</button>
						<button
							type="button"
							data-sidebar-bulk-archive
							onClick={() => archiveSelection(!allSelectedArchived)}
							disabled={selectedSessions.length === 0}
							title={allSelectedArchived ? t("sidebar.bulk.unarchive") : t("sidebar.bulk.archive")}
							aria-label={allSelectedArchived ? t("sidebar.bulk.unarchive") : t("sidebar.bulk.archive")}
							className={cx(utilityButton, "disabled:pointer-events-none disabled:opacity-40")}
						>
							{allSelectedArchived ? (
								<ArchiveRestore size={15} strokeWidth={1.75} />
							) : (
								<Archive size={15} strokeWidth={1.75} />
							)}
						</button>
						<button
							type="button"
							data-sidebar-bulk-delete
							onClick={() => setPendingDelete({ kind: "selection", sessions: selectedSessions })}
							disabled={selectedSessions.length === 0}
							title={t("sidebar.bulk.delete")}
							aria-label={t("sidebar.bulk.delete")}
							className={cx(
								utilityButton,
								"hover:!bg-[var(--omp-tool-error-bg)] hover:!text-[var(--omp-error)] disabled:pointer-events-none disabled:opacity-40",
							)}
						>
							<Trash2 size={15} strokeWidth={1.75} />
						</button>
						<button
							type="button"
							onClick={endSelection}
							title={t("sidebar.bulk.cancel")}
							aria-label={t("sidebar.bulk.cancel")}
							className={utilityButton}
						>
							<X size={15} strokeWidth={1.75} />
						</button>
					</div>
				)}

				<SidebarQuotas />

				{/* Footer: ultra-compact 28px bar with Settings on the left and Theme/Language on the right. */}
				<div className="flex h-7 shrink-0 items-center gap-0.5 border-t border-[var(--omp-border-muted)] px-1.5">
					<button
						type="button"
						data-sidebar-settings
						onClick={() => useUiStore.getState().openSettings()}
						title={t("titlebar.settings")}
						aria-label={t("titlebar.settings")}
						className={utilityButton}
					>
						<Settings aria-hidden="true" size={13} strokeWidth={1.75} />
					</button>
					<div className="flex-1" />
					<button
						type="button"
						onClick={openThemePicker}
						title={t("themePicker.aria")}
						aria-label={t("themePicker.aria")}
						className={utilityButton}
					>
						<Palette aria-hidden="true" size={13} strokeWidth={1.75} />
					</button>
					<LangSwitcher className={utilityButton} iconSize={13} placement="above" />
				</div>
				<div
					role="separator"
					aria-orientation="vertical"
					onPointerDown={startSidebarDrag}
					onPointerMove={onSidebarDrag}
					onPointerUp={endSidebarDrag}
					onPointerCancel={endSidebarDrag}
					onLostPointerCapture={endSidebarDrag}
					className="absolute inset-y-0 right-0 z-10 w-1 translate-x-1/2 cursor-col-resize transition-colors hover:bg-[var(--omp-accent)]/40 active:bg-[var(--omp-accent)] max-[1000px]:hidden"
				/>
			</aside>
			{/* App-wide tools: draggable into the primary sidebar list or pinned in one click (#67). */}
			{moreMenu &&
				secondaryNavigation.length > 0 &&
				createPortal(
					<div
						ref={moreMenuRef}
						role="menu"
						data-sidebar-more-menu=""
						data-yields-to-dialog=""
						style={{
							left: Math.max(
								8,
								Math.min(moreMenu.x, (Number.isFinite(window.innerWidth) ? window.innerWidth : 1024) - 296),
							),
							top: Math.max(
								8,
								Math.min(moreMenu.y, (Number.isFinite(window.innerHeight) ? window.innerHeight : 768) - 280),
							),
						}}
						className="omp-pop-in fixed z-[100] min-w-[240px] max-w-[310px] rounded-xl border border-(--omp-modal-border) bg-(--omp-modal-bg) p-1.5 shadow-(--omp-shadow-lg)"
					>
						{secondaryNavigation.map(item => {
							const Icon = item.icon;
							const selected = item.page !== undefined && item.page === workspacePage;
							return (
								<div
									key={item.id}
									draggable
									data-more-nav-item={item.id}
									onDragStart={event => startNavDrag(item.id, event)}
									onDragEnd={finishNavDrag}
									className={cx(
										"group/more flex items-center gap-1 rounded-lg pr-1 hover:bg-(--omp-sidebar-item-hover)",
										selected && "bg-(--omp-sidebar-item-hover) font-medium",
										draggingNavId === item.id && "opacity-50",
									)}
								>
									<button
										type="button"
										role="menuitem"
										aria-current={selected ? "page" : undefined}
										onClick={() => {
											setMoreMenu(null);
											item.onClick();
										}}
										className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-omp-md text-(--omp-text) focus:outline-none"
									>
										<GripVertical
											aria-hidden="true"
											size={13}
											className="shrink-0 cursor-grab text-(--omp-dim) opacity-60 group-hover/more:opacity-100"
										/>
										<Icon aria-hidden="true" size={14} className="shrink-0 text-(--omp-muted)" />
										<span className="min-w-0 flex-1 truncate">{item.label}</span>
										{item.shortcut && (
											<span className="shrink-0 whitespace-nowrap font-mono text-omp-xxs text-(--omp-dim)">
												{item.shortcut}
											</span>
										)}
									</button>
									<button
										type="button"
										aria-label={t("sidebar.navigation.pin")}
										title={t("sidebar.navigation.pin")}
										data-pin-nav-item={item.id}
										onClick={event => {
											event.stopPropagation();
											void setPinnedNavIds(pinNavItemId(pinnedNavIds, item.id, validNavIds));
										}}
										className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-(--omp-dim) opacity-70 hover:bg-(--omp-selected-bg) hover:text-(--omp-text) group-hover/more:opacity-100"
									>
										<Pin aria-hidden="true" size={12} />
									</button>
								</div>
							);
						})}
						{pinnedNavIds !== null && (
							<div className="mt-1 border-t border-(--omp-border-muted) pt-1">
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										void setPinnedNavIds(null);
										setMoreMenu(null);
									}}
									className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-omp-sm text-(--omp-muted) hover:bg-(--omp-sidebar-item-hover) hover:text-(--omp-text)"
								>
									<RefreshCw aria-hidden="true" size={13} className="shrink-0" />
									<span className="truncate">{t("sidebar.navigation.reset")}</span>
								</button>
							</div>
						)}
					</div>,
					document.body,
				)}

			{navMenu && (
				<ContextMenu
					x={navMenu.anchor.x}
					y={navMenu.anchor.y}
					onClose={() => setNavMenu(null)}
					items={[
						{
							id: "nav-unpin",
							label: t("sidebar.navigation.unpin"),
							icon: PinOff,
							onSelect: () => {
								void setPinnedNavIds(unpinNavItemId(pinnedNavIds, navMenu.itemId, validNavIds));
								setNavMenu(null);
							},
						},
						...(pinnedNavIds !== null
							? [
									{
										id: "nav-reset",
										label: t("sidebar.navigation.reset"),
										icon: RefreshCw,
										onSelect: () => {
											void setPinnedNavIds(null);
											setNavMenu(null);
										},
									},
								]
							: []),
					]}
				/>
			)}

			{projectSettings && (
				<ProjectSettingsDialog
					key={projectSettings.cwd}
					cwd={projectSettings.cwd}
					name={projectSettings.name}
					onClose={() => setProjectSettings(null)}
				/>
			)}

			{/* Workspace group menu: project settings, new sessions, pin, delete. */}
			{groupMenu &&
				(() => {
					const groupHasBusySession = groupMenu.group.sessions.some(isSessionBusy);
					return (
						<ContextMenu
							x={groupMenu.anchor.x}
							y={groupMenu.anchor.y}
							trigger={groupMenu.trigger}
							onClose={() => setGroupMenu(null)}
							items={[
								{
									id: "group-settings",
									label: t("sidebar.menu.rename"),
									icon: Pencil,
									onSelect: () => {
										setProjectSettings(groupMenu.group);
										setGroupMenu(null);
									},
								},
								{
									id: "group-new-agent",
									label: t("sidebar.menu.newAgentHere"),
									icon: SquareTerminal,
									onSelect: () => {
										setGroupMenu(null);
										startProjectSession(groupMenu.group.cwd);
									},
								},
								{
									id: "group-new-worktree",
									label: t("sidebar.menu.newWorktreeHere"),
									icon: GitBranchPlus,
									onSelect: () => {
										setGroupMenu(null);
										useUiStore.getState().openWorktreeDialog({ baseCwd: groupMenu.group.cwd });
									},
								},
								{
									id: "group-select",
									label: t("sidebar.menu.selectSessions"),
									icon: ListChecks,
									onSelect: () => {
										setGroupMenu(null);
										setCollapsed(prev => ({ ...prev, [groupMenu.group.cwd]: false }));
										startSelection(groupMenu.group.sessions.map(session => session.path));
									},
								},
								{
									id: "group-pin",
									label: pinnedGroups.includes(groupMenu.group.cwd)
										? t("sidebar.menu.unpin")
										: t("sidebar.menu.pin"),
									icon: pinnedGroups.includes(groupMenu.group.cwd) ? PinOff : Pin,
									onSelect: () => {
										useSidebarPrefs.getState().toggleGroupPin(groupMenu.group.cwd);
										setGroupMenu(null);
									},
								},
								...(groupMenu.group.sessions.length === 0
									? [
											{
												id: "group-remove",
												label: t("sidebar.menu.removeWorkspace"),
												icon: FolderMinus,
												danger: true,
												onSelect: () => {
													void useSidebarPrefs.getState().removeWorkspace(groupMenu.group.cwd);
													setGroupMenu(null);
												},
											},
										]
									: [
											{
												id: "group-remove",
												label: t("sidebar.removeWorkspace"),
												icon: FolderMinus,
												onSelect: () => {
													const targetCwd = groupMenu.group.cwd;
													const prefs = useSidebarPrefs.getState();
													if (prefs.registeredWorkspaces.includes(targetCwd)) {
														void prefs.removeWorkspace(targetCwd);
													} else {
														if (prefs.pinnedGroups.includes(targetCwd))
															void prefs.toggleGroupPin(targetCwd);
														if (targetCwd in prefs.groupAliases)
															void prefs.setGroupAlias(targetCwd, null);
													}
													setGroupMenu(null);
												},
											},
											{
												id: "group-delete",
												label: t("sidebar.menu.deleteSessions"),
												icon: Trash2,
												danger: true,
												disabled: groupHasBusySession,
												disabledReason: t("sidebar.deleteGroupStreaming"),
												onSelect: () => {
													setPendingDelete({ kind: "group", group: groupMenu.group });
													setGroupMenu(null);
												},
											},
										]),
							]}
						/>
					);
				})()}

			{/* Session row menu: open variants, per-task rename, pin, and delete. */}
			{sessionMenu &&
				(() => {
					const targetBusy = isSessionBusy(sessionMenu.session);
					return (
						<ContextMenu
							x={sessionMenu.anchor.x}
							y={sessionMenu.anchor.y}
							onClose={() => setSessionMenu(null)}
							items={[
								{
									id: "session-open",
									label: t("sidebar.menu.open"),
									icon: ChevronRight,
									onSelect: () => {
										setSessionMenu(null);
										void openSession(sessionMenu.session);
									},
								},
								{
									id: "session-open-window",
									label: t("sidebar.openInNewWindow"),
									icon: ExternalLink,
									onSelect: () => {
										setSessionMenu(null);
										void openSessionInNewWindow(sessionMenu.session);
									},
								},
								...(sessionMenu.session.id
									? [
											{
												id: "session-copy-id",
												label: t("sessionRef.copyId"),
												icon: Copy,
												onSelect: () => {
													const id = sessionMenu.session.id;
													setSessionMenu(null);
													void copySessionId(id);
												},
											},
											{
												id: "session-insert-ref",
												label: t("sessionRef.insertInComposer"),
												icon: AtSign,
												onSelect: () => {
													const id = sessionMenu.session.id;
													setSessionMenu(null);
													insertSessionReference(id);
												},
											},
											{
												id: "session-copy-link",
												label: t("sessionRef.copyLink"),
												icon: Link2,
												onSelect: () => {
													const id = sessionMenu.session.id;
													setSessionMenu(null);
													void copySessionLink(id);
												},
											},
										]
									: []),
								{
									id: "session-tags",
									label: t("sidebar.tags.edit"),
									icon: Tag,
									onSelect: () => {
										setTagDraft("");
										setTagMenu({ anchor: sessionMenu.anchor, session: sessionMenu.session });
										setSessionMenu(null);
									},
								},
								{
									id: "session-add-folder",
									label: t("folders.add"),
									icon: FolderPlus,
									onSelect: () => {
										setAddToFolders({
											anchor: sessionMenu.anchor,
											source: {
												paths: selection?.has(sessionMenu.session.path)
													? selectedSessions.map(entry => entry.path)
													: [sessionMenu.session.path],
											},
										});
										setSessionMenu(null);
									},
								},
								...(activeFolder === DEFAULT_FOLDER
									? []
									: [
											{
												id: "session-remove-folder",
												label: t("folders.remove"),
												icon: X,
												onSelect: () => {
													removeFolderReference(sessionMenu.session);
													setSessionMenu(null);
												},
											},
										]),
								{
									id: "session-rename",
									label: t("sidebar.rename"),
									icon: Pencil,
									disabled: targetBusy,
									disabledReason: t("sidebar.menu.taskRunning"),
									onSelect: () => {
										setSessionMenu(null);
										startRename(sessionMenu.session);
									},
								},
								{
									id: "session-pin",
									label: pinnedSessions.includes(sessionMenu.session.path)
										? t("sidebar.menu.unpin")
										: t("sidebar.menu.pin"),
									icon: pinnedSessions.includes(sessionMenu.session.path) ? PinOff : Pin,
									onSelect: () => {
										const pinned = !pinnedSessions.includes(sessionMenu.session.path);
										useSidebarPrefs.getState().toggleSessionPin(sessionMenu.session.path);
										setSessionMenu(null);
										void tabRpc
											.setSessionPinned(sessionMenu.session.id, pinned)
											.then(response => {
												if (!response.success) {
													toast({ variant: "warning", message: t("sidebar.pinSyncFailed") });
												}
											})
											.catch(() => {
												toast({ variant: "warning", message: t("sidebar.pinSyncFailed") });
											});
									},
								},
								{
									id: "session-archive",
									label: isArchived(sessionMenu.session)
										? t("sidebar.menu.unarchive")
										: t("sidebar.menu.archive"),
									icon: isArchived(sessionMenu.session) ? ArchiveRestore : Archive,
									onSelect: () => {
										setSessionMenu(null);
										// Unarchiving a session in an archived family brings the family back.
										const line = archivedLine(sessionMenu.session);
										void useSidebarPrefs
											.getState()
											.setSessionsArchived(
												line.length > 0 ? line : [sessionMenu.session.path],
												line.length === 0,
											);
									},
								},
								{
									id: "session-select",
									label: t("sidebar.menu.select"),
									icon: ListChecks,
									onSelect: () => {
										setSessionMenu(null);
										startSelection([...(selection ?? []), sessionMenu.session.path]);
									},
								},
								{
									id: "session-delete",
									label: t("common.delete"),
									icon: Trash2,
									danger: true,
									disabled: targetBusy,
									disabledReason: t("sidebar.menu.taskRunning"),
									onSelect: () => {
										requestDeleteSession(sessionMenu.session);
										setSessionMenu(null);
									},
								},
							]}
						/>
					);
				})()}

			{tagMenu &&
				createPortal(
					<div
						ref={tagMenuRef}
						role="dialog"
						aria-label={t("sidebar.tags.edit")}
						className="fixed z-[90] w-56 rounded-xl border border-[var(--omp-border)] bg-[var(--omp-bg-elevated)] p-2.5 shadow-[var(--omp-shadow-lg)]"
						style={{
							left: Math.max(
								8,
								Math.min(tagMenu.anchor.x, (typeof window !== "undefined" ? window.innerWidth : 1024) - 236),
							),
							top: Math.max(
								8,
								Math.min(tagMenu.anchor.y, (typeof window !== "undefined" ? window.innerHeight : 768) - 240),
							),
						}}
					>
						<div className="mb-1.5 flex items-center justify-between text-omp-xs font-semibold text-[var(--omp-text)]">
							<span>{t("sidebar.tags.edit")}</span>
							<button
								aria-label={t("common.close")}
								className="rounded p-0.5 text-[var(--omp-dim)] hover:text-[var(--omp-text)]"
								onClick={() => setTagMenu(null)}
								type="button"
							>
								<X size={12} />
							</button>
						</div>
						<div className="mb-2 flex flex-wrap gap-1">
							{[
								...new Set([
									...SESSION_TAG_PRESETS,
									...allAssignedTags,
									...(sessionTags[tagMenu.session.path] ?? []),
								]),
							].map(tag => {
								const assigned = (sessionTags[tagMenu.session.path] ?? []).includes(tag);
								return (
									<button
										key={tag}
										type="button"
										onClick={() =>
											void useSidebarPrefs.getState().toggleSessionTag(tagMenu.session.path, tag)
										}
										className={cx(
											"inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-omp-xs transition-colors",
											assigned
												? "border-transparent text-white"
												: "border-[var(--omp-border-muted)] text-[var(--omp-muted)] hover:border-[var(--omp-border)] hover:text-[var(--omp-text)]",
										)}
										style={assigned ? { backgroundColor: `hsl(${avatarHue(tag)} 50% 42%)` } : undefined}
									>
										<span>{tag}</span>
									</button>
								);
							})}
						</div>
						<div className="flex items-center gap-1">
							<input
								aria-label={t("sidebar.tags.addPlaceholder")}
								className="min-w-0 flex-1 rounded border border-[var(--omp-border)] bg-transparent px-2 py-1 text-omp-xs text-[var(--omp-text)] outline-none focus:border-[var(--omp-accent)]"
								onChange={e => setTagDraft(e.target.value)}
								onKeyDown={e => {
									if (isImeKeyEvent(e)) return;
									if (e.key === "Enter") {
										e.preventDefault();
										const normalized = normalizeSessionTag(tagDraft);
										if (!normalized) return;
										const existing = useSidebarPrefs.getState().sessionTags[tagMenu.session.path] ?? [];
										if (!existing.includes(normalized)) {
											void useSidebarPrefs
												.getState()
												.setSessionTags(tagMenu.session.path, [...existing, normalized]);
										}
										setTagDraft("");
									}
								}}
								placeholder={t("sidebar.tags.addPlaceholder")}
								type="text"
								value={tagDraft}
							/>
							<Button
								disabled={!normalizeSessionTag(tagDraft)}
								onClick={() => {
									const normalized = normalizeSessionTag(tagDraft);
									if (!normalized) return;
									const existing = useSidebarPrefs.getState().sessionTags[tagMenu.session.path] ?? [];
									if (!existing.includes(normalized)) {
										void useSidebarPrefs
											.getState()
											.setSessionTags(tagMenu.session.path, [...existing, normalized]);
									}
									setTagDraft("");
								}}
								size="sm"
								variant="secondary"
							>
								{t("sidebar.tags.add")}
							</Button>
						</div>
					</div>,
					document.body,
				)}
			{addToFolders && <AddToSessionFolders {...addToFolders} onClose={() => setAddToFolders(null)} />}
			<ConfirmDialog
				open={pendingDelete?.kind === "group" || pendingDelete?.kind === "selection"}
				title={
					pendingDelete?.kind === "group"
						? t("sidebar.deleteGroupConfirm")
						: pendingDelete?.kind === "selection"
							? t("sidebar.bulk.deleteConfirm", { count: pendingDelete.sessions.length })
							: t("sidebar.deleteConfirm")
				}
				message={
					deleteProgress ? (
						<span className="flex items-center gap-2">
							<LoaderCircle aria-hidden="true" size={14} className="shrink-0 animate-spin" />
							{t("sidebar.bulk.deleting", { done: deleteProgress.done, total: deleteProgress.total })}
						</span>
					) : pendingDelete?.kind === "group" ? (
						t("sidebar.deleteGroupMessage", {
							name: pendingDelete.group.name,
							count: listedCount(pendingDelete.group.sessions),
						})
					) : pendingDelete?.kind === "selection" ? (
						t("sidebar.bulk.deleteMessage", { count: pendingDelete.sessions.length })
					) : (
						""
					)
				}
				warning={
					pendingDelete?.kind === "group" || pendingDelete?.kind === "selection"
						? t("sidebar.deleteGroupWarning")
						: undefined
				}
				busy={deleting}
				onConfirm={() => {
					if (pendingDelete?.kind === "group") void confirmDeleteGroup(pendingDelete.group);
					else if (pendingDelete?.kind === "selection") void confirmDeleteSelection(pendingDelete.sessions);
				}}
				onCancel={() => {
					if (!deleting) setPendingDelete(null);
				}}
			/>
		</>
	);
}
