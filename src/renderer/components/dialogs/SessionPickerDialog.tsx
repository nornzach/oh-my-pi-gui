/**
 * Resume-session picker: searchable list of on-disk sessions. Search mirrors
 * the TUI session-selector — literal matches first (recency order), then
 * subsequence fuzzy matches over title/firstMessage/cwd, then full-transcript
 * content hits from the main-process session-file grep. Scope toggles between
 * this folder and all projects (TUI Tab parity); sort and path display are
 * user options. Selection calls rpc.switchSession and rehydrates the renderer
 * stores. Follows the ModelPicker overlay pattern.
 */

import { useVirtualizer } from "@tanstack/react-virtual";
import {
	ArrowDownAZ,
	AtSign,
	Check,
	ChevronDown,
	ChevronRight,
	Clock,
	Copy,
	Folder,
	FolderTree,
	GitBranch,
	Globe,
	History,
	Link2,
	MessageCircle,
	RotateCw,
	Search,
} from "lucide-react";
import {
	memo,
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	useCallback,
	useEffect,
	useId,
	useMemo,
	useRef,
	useState,
} from "react";
import type { SessionInfo } from "../../../shared/ipc-types";
import { isFocusedTabBusy, requestSessionSwitch, switchSessionNow } from "../../hooks/use-session-switch";
import { snippetParts } from "../../lib/conversation-search";
import { describeError } from "../../lib/errors";
import { basename, cx, formatTimeAgo } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { copySessionId, copySessionLink, insertSessionReference } from "../../lib/session-reference";
import { mergeContentMatches, rankSessions, type SessionSortMode, shortModelId } from "../../lib/session-search";
import { browsableSessions, foldAutomaticForkFamilies } from "../../lib/session-tree";
import { useTabRpc } from "../../lib/tab-rpc";
import { useSessionStore } from "../../stores/session";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Badge, Button, kbdClass, Modal, Spinner } from "../common";
import { anchorFromEvent, ContextMenu, type ContextMenuAnchor } from "../common/ContextMenu";

type SessionScope = "local" | "global";

/** Delay before the main-process content grep is consulted for the current query. */
const CONTENT_SEARCH_DEBOUNCE_MS = 200;
/** Minimum query length for content augmentation (single characters match everything). */
const CONTENT_SEARCH_MIN_QUERY = 2;
/** Row count above which the session list switches to virtualized windowing. */
const SESSION_VIRTUALIZE_THRESHOLD = 40;
const MAX_LOCAL_SESSION_CACHE_ENTRIES = 16;

let cachedGlobalSessions: SessionInfo[] | undefined;
const cachedLocalSessionsByCwd = new Map<string, SessionInfo[]>();

function localScopeCacheKey(cwd: string): string {
	return cwd.trim() || "__default__";
}

function readCachedSessions(scope: SessionScope, cwd: string): SessionInfo[] | undefined {
	return scope === "global" ? cachedGlobalSessions : cachedLocalSessionsByCwd.get(localScopeCacheKey(cwd));
}

function writeCachedSessions(scope: SessionScope, cwd: string, list: SessionInfo[]): void {
	if (scope === "global") {
		cachedGlobalSessions = list;
		return;
	}
	const key = localScopeCacheKey(cwd);
	if (cachedLocalSessionsByCwd.has(key)) cachedLocalSessionsByCwd.delete(key);
	cachedLocalSessionsByCwd.set(key, list);
	while (cachedLocalSessionsByCwd.size > MAX_LOCAL_SESSION_CACHE_ENTRIES) {
		const oldest = cachedLocalSessionsByCwd.keys().next().value;
		if (oldest === undefined) break;
		cachedLocalSessionsByCwd.delete(oldest);
	}
}

export function clearSessionPickerSwrCache(): void {
	cachedGlobalSessions = undefined;
	cachedLocalSessionsByCwd.clear();
}

interface SessionPickerRowProps {
	session: SessionInfo;
	index: number;
	listboxId: string;
	nested: boolean;
	foldedCount: number;
	isCurrent: boolean;
	isActive: boolean;
	isExpanded: boolean;
	isContentOnly: boolean;
	contentSnippet: string | undefined;
	isHeld: boolean;
	isSwitching: boolean;
	anySwitching: boolean;
	effectiveShowPath: boolean;
	onSelect: (session: SessionInfo) => void;
	onToggleFamily: (headPath: string) => void;
	onCopyId: (sessionId: string) => void;
	onContextMenu: (event: ReactMouseEvent<HTMLDivElement>, session: SessionInfo) => void;
}

const SessionPickerRow = memo(function SessionPickerRow({
	session,
	index,
	listboxId,
	nested,
	foldedCount,
	isCurrent,
	isActive,
	isExpanded,
	isContentOnly,
	contentSnippet,
	isHeld,
	isSwitching,
	anySwitching,
	effectiveShowPath,
	onSelect,
	onToggleFamily,
	onCopyId,
	onContextMenu,
}: SessionPickerRowProps) {
	const t = useT();
	const title = session.title ?? session.firstMessage ?? t("sessionPicker.untitled");
	const expandLabel = isExpanded
		? t("sessionFork.collapseHistory", { count: foldedCount })
		: t("sessionFork.expandHistory", { count: foldedCount });
	return (
		<div
			aria-selected={isCurrent}
			data-option-index={index}
			data-nested-branch={nested || undefined}
			id={`${listboxId}-option-${index}`}
			onContextMenu={event => {
				if (!session.id) return;
				onContextMenu(event, session);
			}}
			role="option"
			className={cx(
				"group flex items-center gap-1 rounded-md transition-colors",
				nested && "ml-5",
				isActive ? "bg-(--omp-selected-bg)" : "hover:bg-(--omp-bg-tertiary)",
			)}
		>
			<button
				className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-1.5 text-left"
				disabled={anySwitching}
				onMouseDown={event => event.preventDefault()}
				onClick={() => onSelect(session)}
				tabIndex={-1}
				type="button"
			>
				{nested ? (
					<GitBranch className="shrink-0 text-(--omp-dim)" size={12} />
				) : (
					<History className="shrink-0 text-(--omp-dim)" size={13} />
				)}
				{session.kind === "chat" && (
					<MessageCircle className="shrink-0 text-(--omp-muted)" size={12} aria-label={t("tabs.kind.chat")} />
				)}
				<span className="min-w-0 flex-1">
					<span
						className={`block truncate text-omp-xs ${isCurrent ? "font-semibold text-(--omp-accent)" : "font-medium text-(--omp-text)"}`}
					>
						{title}
					</span>
					<span className="block truncate text-omp-xs text-(--omp-muted)">
						{effectiveShowPath && session.cwd ? session.cwd : basename(session.cwd)} ·{" "}
						{t("sessionPicker.messageCount", { count: session.messageCount })} · {formatTimeAgo(session.modified)}
					</span>
					{contentSnippet && (
						<span className="mt-0.5 block truncate text-omp-xxs text-(--omp-dim)">
							{snippetParts(contentSnippet).map((part, partIndex) =>
								part.match ? (
									<mark className="omp-hl" key={partIndex}>
										{part.text}
									</mark>
								) : (
									<span key={partIndex}>{part.text}</span>
								),
							)}
						</span>
					)}
				</span>
				{session.forkTrigger && (nested || session.forkTrigger !== "linked") && (
					<Badge className="shrink-0" variant="muted">
						{t(`sessionFork.trigger.${session.forkTrigger}`)}
					</Badge>
				)}
				{session.model && (
					<span
						className="omp-session-model-badge shrink-0"
						title={t("sidebar.lastModel", { model: session.model })}
					>
						{shortModelId(session.model)}
					</span>
				)}
				{isContentOnly && (
					<Badge className="shrink-0" variant="info">
						{t("sessionPicker.contentMatch")}
					</Badge>
				)}
				{!isCurrent && isHeld && (
					<Badge className="shrink-0" variant="warning">
						{t("sessionPicker.inUse")}
					</Badge>
				)}
				{isSwitching && <Spinner size="sm" />}
				{isCurrent && <Check className="shrink-0 text-(--omp-accent)" size={13} />}
			</button>
			{session.id && (
				<button
					type="button"
					tabIndex={-1}
					data-copy-session-id={session.id}
					aria-label={t("sessionRef.copyId")}
					title={`${t("sessionRef.copyId")} (${session.id})`}
					onMouseDown={event => event.preventDefault()}
					onClick={event => {
						event.stopPropagation();
						onCopyId(session.id);
					}}
					className={cx(
						"omp-pressable flex shrink-0 items-center justify-center rounded-md p-1 text-(--omp-dim) transition-opacity hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text)",
						foldedCount === 0 && "mr-1.5",
						isActive ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus:opacity-100",
					)}
				>
					<Copy size={12} />
				</button>
			)}
			{foldedCount > 0 && (
				<button
					type="button"
					tabIndex={-1}
					data-expand-family={session.path}
					aria-expanded={isExpanded}
					aria-label={expandLabel}
					title={expandLabel}
					onMouseDown={event => event.preventDefault()}
					onClick={event => {
						event.stopPropagation();
						onToggleFamily(session.path);
					}}
					className="omp-pressable mr-1.5 flex shrink-0 items-center gap-0.5 rounded-md border border-(--omp-border-muted) px-1.5 py-1 text-omp-xxs font-medium tabular-nums text-(--omp-muted) hover:border-(--omp-border-accent) hover:text-(--omp-text)"
				>
					{isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
					<GitBranch size={10} />
					<span>{foldedCount}</span>
				</button>
			)}
		</div>
	);
});

export function SessionPickerDialog() {
	const open = useUiStore(state => state.sessionPickerOpen);
	if (!open) return null;
	return <SessionPickerDialogOpen open={open} />;
}

function SessionPickerDialogOpen({ open }: { open: boolean }) {
	const t = useT();
	const tabRpc = useTabRpc();
	const close = useUiStore(state => state.closeSessionPicker);
	const sessionId = useSessionStore(state => state.sessionId);
	const cwd = useSessionStore(state => state.cwd);

	const [query, setQuery] = useState("");
	const [sessions, setSessions] = useState<SessionInfo[]>(() => cachedGlobalSessions ?? []);
	const [scope, setScope] = useState<SessionScope>("global");
	const [sortMode, setSortMode] = useState<SessionSortMode>("recent");
	// null = follow the scope default (paths shown in all-projects scope).
	const [showPath, setShowPath] = useState<boolean | null>(null);
	const [loading, setLoading] = useState(() => cachedGlobalSessions === undefined);
	const [hasLoaded, setHasLoaded] = useState(() => cachedGlobalSessions !== undefined);
	const [switching, setSwitching] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [activeIndex, setActiveIndex] = useState(0);
	const [contentSearch, setContentSearch] = useState<{
		query: string;
		scope: SessionScope;
		matches: ReadonlyMap<string, string | undefined>;
	} | null>(null);
	const [expandedFamilies, setExpandedFamilies] = useState<ReadonlySet<string>>(new Set());
	const [heldSessionIds, setHeldSessionIds] = useState<ReadonlySet<string>>(new Set());
	const [rowMenu, setRowMenu] = useState<{ anchor: ContextMenuAnchor; session: SessionInfo } | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const listboxId = useId();
	const listGenRef = useRef(0);
	const switchingRef = useRef(false);
	const searchGenerationRef = useRef(0);
	const cwdRef = useRef(cwd);
	cwdRef.current = cwd;

	const effectiveShowPath = showPath ?? scope === "global";

	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		const gen = ++listGenRef.current;
		const cachedGlobal = attempt === 0 ? readCachedSessions("global", cwdRef.current) : undefined;
		setQuery("");
		setScope("global");
		setSortMode("recent");
		setShowPath(null);
		setError(null);
		switchingRef.current = false;
		setSwitching(null);
		setActiveIndex(0);
		setContentSearch(null);
		setExpandedFamilies(new Set());
		setHeldSessionIds(new Set());
		setRowMenu(null);
		searchGenerationRef.current++;
		if (cachedGlobal !== undefined) {
			// SWR reopen: paint cached global list immediately while revalidating from disk.
			setSessions(cachedGlobal);
			setLoading(false);
		} else {
			setLoading(true);
		}
		requestAnimationFrame(() => inputRef.current?.focus());
		let cancelled = false;
		void (async () => {
			try {
				const global = browsableSessions(await window.omp.sessions.list("global"));
				if (cancelled || listGenRef.current !== gen) return;
				writeCachedSessions("global", cwdRef.current, global);
				setSessions(global);
				setScope("global");
				setHasLoaded(true);
				if (attempt !== 0) setAttempt(0);
			} catch (cause) {
				if (!cancelled && listGenRef.current === gen && cachedGlobal === undefined) {
					setError(describeError(cause));
				}
			} finally {
				if (!cancelled && listGenRef.current === gen) {
					setHasLoaded(true);
					setLoading(false);
				}
			}
		})();
		return () => {
			cancelled = true;
			listGenRef.current += 1;
		};
	}, [attempt]);

	useEffect(() => {
		if (!open || !window.omp?.rpc || typeof tabRpc.getSessionLease !== "function") return;
		if (sessions.length === 0) {
			setHeldSessionIds(new Set());
			return;
		}
		const ids = sessions
			.map(item => item.id)
			.filter((id): id is string => Boolean(id) && id !== sessionId)
			.slice(0, 120);
		if (ids.length === 0) {
			setHeldSessionIds(new Set());
			return;
		}
		let cancelled = false;
		try {
			void Promise.resolve(tabRpc.getSessionLease(ids))
				.then(res => {
					if (cancelled || !res.success || !res.data) return;
					const held = (res.data as { held?: string[] }).held;
					if (Array.isArray(held)) setHeldSessionIds(new Set(held));
				})
				.catch(() => {});
		} catch {
			// Ignore when RPC bridge is unavailable in unit-test environments.
		}
		return () => {
			cancelled = true;
		};
	}, [open, sessions, sessionId, tabRpc]);

	const switchScope = async (target: SessionScope, options?: { force?: boolean }) => {
		if ((!options?.force && target === scope) || switchingRef.current || switching !== null) return;
		const gen = ++listGenRef.current;
		const scopeCwd = cwdRef.current;
		setRowMenu(null);
		setError(null);
		setActiveIndex(0);
		const cached = options?.force ? undefined : readCachedSessions(target, scopeCwd);
		if (cached !== undefined) {
			setSessions(cached);
			setScope(target);
			setLoading(false);
		} else {
			setLoading(true);
		}
		try {
			const list = browsableSessions(await window.omp.sessions.list(target));
			if (listGenRef.current !== gen) return;
			writeCachedSessions(target, scopeCwd, list);
			setSessions(list);
			setScope(target);
			if (attempt !== 0) setAttempt(0);
		} catch (cause) {
			if (listGenRef.current === gen && cached === undefined) setError(describeError(cause));
		} finally {
			if (listGenRef.current === gen) setLoading(false);
		}
	};

	// If workspace `cwd` changes while viewing local project sessions, isolate & reload for the new `cwd`.
	const prevLocalCwdRef = useRef(cwd);
	useEffect(() => {
		if (prevLocalCwdRef.current === cwd) return;
		prevLocalCwdRef.current = cwd;
		if (scope !== "local") return;
		const gen = ++listGenRef.current;
		const cached = readCachedSessions("local", cwd);
		setError(null);
		setActiveIndex(0);
		if (cached !== undefined) {
			setSessions(cached);
			setLoading(false);
		} else {
			setSessions([]);
			setLoading(true);
		}
		void window.omp.sessions
			.list("local")
			.then(raw => {
				if (listGenRef.current !== gen) return;
				const list = browsableSessions(raw);
				writeCachedSessions("local", cwd, list);
				setSessions(list);
			})
			.catch(cause => {
				if (listGenRef.current === gen && cached === undefined) setError(describeError(cause));
			})
			.finally(() => {
				if (listGenRef.current === gen) setLoading(false);
			});
	}, [cwd, scope]);

	// Debounced full-transcript content search (main-process grep over the
	// session files). Best-effort: failures simply yield no content matches.
	useEffect(() => {
		const generation = ++searchGenerationRef.current;
		const q = query.trim();
		setContentSearch(null);
		if (!open || q.length < CONTENT_SEARCH_MIN_QUERY) {
			return () => {
				searchGenerationRef.current++;
			};
		}
		const timer = setTimeout(() => {
			window.omp.sessions
				.search(q, scope)
				.then(matches => {
					if (searchGenerationRef.current !== generation) return;
					const next = new Map<string, string | undefined>();
					for (const item of matches) {
						if (typeof item === "string") next.set(item, undefined);
						else next.set(item.path, item.snippet);
					}
					setContentSearch({ query: q, scope, matches: next });
				})
				.catch(() => {
					if (searchGenerationRef.current === generation) setContentSearch(null);
				});
		}, CONTENT_SEARCH_DEBOUNCE_MS);
		return () => {
			clearTimeout(timer);
			searchGenerationRef.current++;
		};
	}, [open, query, scope]);

	const activeContentMatches = useMemo(() => {
		const q = query.trim();
		if (!contentSearch || contentSearch.query !== q || contentSearch.scope !== scope) {
			return new Map<string, string | undefined>();
		}
		return contentSearch.matches;
	}, [contentSearch, query, scope]);

	const { filtered, contentOnly, foldedByHead } = useMemo(() => {
		const ranked = rankSessions(sessions, query, sortMode);
		const contentPaths = new Set(activeContentMatches.keys());
		const merged = mergeContentMatches(ranked, sessions, contentPaths);
		const metaPaths = new Set(ranked.map(session => session.path));
		const only = new Set<string>();
		for (const session of merged) {
			if (!metaPaths.has(session.path)) only.add(session.path);
		}
		if (query.trim().length > 0) {
			return { filtered: merged, contentOnly: only, foldedByHead: new Map<string, SessionInfo[]>() };
		}
		const folded = foldAutomaticForkFamilies(merged, item => item.id === sessionId);
		return { filtered: folded.roots, contentOnly: only, foldedByHead: folded.foldedByHead };
	}, [sessions, query, sortMode, activeContentMatches, sessionId]);

	const displayRows = useMemo(() => {
		const rows: { session: SessionInfo; nested: boolean; parentHeadPath?: string; foldedCount: number }[] = [];
		for (const session of filtered) {
			const children = foldedByHead.get(session.path) ?? [];
			rows.push({ session, nested: false, foldedCount: children.length });
			if (children.length > 0 && expandedFamilies.has(session.path)) {
				for (const child of children) {
					rows.push({ session: child, nested: true, parentHeadPath: session.path, foldedCount: 0 });
				}
			}
		}
		return rows;
	}, [filtered, foldedByHead, expandedFamilies]);

	const toggleFamily = useCallback((headPath: string) => {
		setExpandedFamilies(prev => {
			const next = new Set(prev);
			if (next.has(headPath)) next.delete(headPath);
			else next.add(headPath);
			return next;
		});
		inputRef.current?.focus();
	}, []);

	const shouldVirtualize = displayRows.length >= SESSION_VIRTUALIZE_THRESHOLD;
	const rowVirtualizer = useVirtualizer({
		count: shouldVirtualize ? displayRows.length : 0,
		getScrollElement: () => listRef.current,
		estimateSize: index => {
			const row = displayRows[index];
			if (!row) return 52;
			const hasSnippet = contentOnly.has(row.session.path) && Boolean(activeContentMatches.get(row.session.path));
			return hasSnippet ? 68 : 52;
		},
		overscan: 8,
		initialRect: { width: 560, height: 420 },
	});

	// Clamp the highlight when the visible list shrinks (search, reload).
	useEffect(() => {
		setActiveIndex(index => Math.min(index, Math.max(0, displayRows.length - 1)));
	}, [displayRows.length]);

	useEffect(() => {
		if (shouldVirtualize && activeIndex >= 0 && activeIndex < displayRows.length) {
			rowVirtualizer.scrollToIndex(activeIndex, { align: "auto" });
		}
		listRef.current?.querySelector(`[data-option-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
	}, [activeIndex, displayRows.length, rowVirtualizer, shouldVirtualize]);

	const select = useCallback(
		async (session: SessionInfo) => {
			if (switchingRef.current || switching !== null) return;
			// Busy sessions route to the switch dialog (new window vs abort) — close
			// the picker first so it doesn't sit behind the modal.
			if (isFocusedTabBusy()) {
				close();
				requestSessionSwitch(session);
				return;
			}
			const gen = listGenRef.current;
			switchingRef.current = true;
			setSwitching(session.path);
			try {
				if ((await switchSessionNow(session)) && listGenRef.current === gen) close();
			} catch (cause) {
				toast({ variant: "error", message: describeError(cause) });
			} finally {
				switchingRef.current = false;
				if (listGenRef.current === gen) setSwitching(null);
			}
		},
		[close, switching],
	);

	const handleSelectRow = useCallback(
		(session: SessionInfo) => {
			void select(session);
		},
		[select],
	);

	const handleCopyRowId = useCallback((id: string) => {
		void copySessionId(id);
		inputRef.current?.focus();
	}, []);

	const handleRowContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>, session: SessionInfo) => {
		setRowMenu({ anchor: anchorFromEvent(event), session });
	}, []);

	const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
		if (isImeKeyEvent(event)) return;
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				setActiveIndex(index => Math.min(index + 1, Math.max(0, displayRows.length - 1)));
				break;
			case "ArrowUp":
				event.preventDefault();
				setActiveIndex(index => Math.max(index - 1, 0));
				break;
			case "Home":
				event.preventDefault();
				setActiveIndex(0);
				break;
			case "End":
				event.preventDefault();
				setActiveIndex(Math.max(0, displayRows.length - 1));
				break;
			case "ArrowRight": {
				const row = displayRows[activeIndex];
				if (row && row.foldedCount > 0 && !expandedFamilies.has(row.session.path)) {
					event.preventDefault();
					toggleFamily(row.session.path);
				}
				break;
			}
			case "ArrowLeft": {
				const row = displayRows[activeIndex];
				if (row && row.foldedCount > 0 && expandedFamilies.has(row.session.path)) {
					event.preventDefault();
					toggleFamily(row.session.path);
				} else if (row?.nested && row.parentHeadPath) {
					event.preventDefault();
					const parentIndex = displayRows.findIndex(r => !r.nested && r.session.path === row.parentHeadPath);
					toggleFamily(row.parentHeadPath);
					if (parentIndex >= 0) setActiveIndex(parentIndex);
				}
				break;
			}
			case "Enter": {
				event.preventDefault();
				const row = displayRows[activeIndex];
				if (row) void select(row.session);
				break;
			}
		}
	};

	// role="listbox" only when option rows actually render (loading / error /
	// empty states are plain status blocks, not listbox children).
	const showOptions = !error && !loading && displayRows.length > 0;

	const toggleButton =
		"flex h-5 w-5 shrink-0 items-center justify-center rounded border border-(--omp-border-muted) text-(--omp-dim) transition-colors hover:text-(--omp-text)";

	return (
		<Modal
			ariaLabel={t("sessionPicker.searchLabel")}
			bodyClassName="p-0"
			chromeless
			onClose={() => {
				if (switchingRef.current || switching !== null) return;
				close();
			}}
			open={open}
			placement="top"
			size="picker"
		>
			<div className="flex h-full flex-col">
				<div className="flex items-center gap-2.5 border-b border-(--omp-border-muted) px-3.5 py-2.5">
					<Search className="shrink-0 text-(--omp-dim)" size={14} />
					<input
						aria-activedescendant={
							showOptions && displayRows.length > 0 ? `${listboxId}-option-${activeIndex}` : undefined
						}
						aria-controls={listboxId}
						aria-expanded={showOptions}
						aria-label={t("sessionPicker.searchLabel")}
						className="min-w-0 flex-1 bg-transparent text-omp-md text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none"
						onChange={event => {
							setQuery(event.target.value);
							setActiveIndex(0);
						}}
						onKeyDown={onKeyDown}
						placeholder={t("sessionPicker.placeholder")}
						ref={inputRef}
						role="combobox"
						value={query}
					/>
					<button
						aria-label={scope === "local" ? t("sessionPicker.scopeToGlobal") : t("sessionPicker.scopeToLocal")}
						aria-pressed={scope === "global"}
						className={cx(
							toggleButton,
							"disabled:opacity-50",
							scope === "global" && "border-(--omp-border-accent) text-(--omp-accent)",
						)}
						disabled={loading || switching !== null}
						onClick={() => void switchScope(scope === "local" ? "global" : "local")}
						title={scope === "local" ? t("sessionPicker.scopeToGlobal") : t("sessionPicker.scopeToLocal")}
						type="button"
					>
						{scope === "local" ? <Folder size={11} /> : <Globe size={11} />}
					</button>
					<button
						aria-label={sortMode === "recent" ? t("sessionPicker.sortAlpha") : t("sessionPicker.sortRecent")}
						className={toggleButton}
						onClick={() => setSortMode(mode => (mode === "recent" ? "alpha" : "recent"))}
						title={sortMode === "recent" ? t("sessionPicker.sortAlpha") : t("sessionPicker.sortRecent")}
						type="button"
					>
						{sortMode === "recent" ? <Clock size={11} /> : <ArrowDownAZ size={11} />}
					</button>
					<button
						aria-label={effectiveShowPath ? t("sessionPicker.hidePaths") : t("sessionPicker.showPaths")}
						aria-pressed={effectiveShowPath}
						className={cx(toggleButton, effectiveShowPath && "border-(--omp-border-accent) text-(--omp-accent)")}
						onClick={() => setShowPath(!effectiveShowPath)}
						title={effectiveShowPath ? t("sessionPicker.hidePaths") : t("sessionPicker.showPaths")}
						type="button"
					>
						<FolderTree size={11} />
					</button>
					<button
						aria-label={t("common.close")}
						className={cx(
							kbdClass("hint"),
							"cursor-pointer transition-colors hover:border-(--omp-border-accent) hover:text-(--omp-text)",
						)}
						onClick={close}
						title={t("common.close")}
						type="button"
					>
						esc
					</button>
				</div>
				<div
					className="min-h-0 flex-1 overflow-y-auto p-1.5"
					id={listboxId}
					ref={listRef}
					role={showOptions ? "listbox" : undefined}
				>
					{error ? (
						<div className="flex flex-col items-center gap-2 py-10 text-center">
							<p role="alert" className="text-omp-xs text-[var(--omp-error)]">
								{error}
							</p>
							<Button
								icon={<RotateCw size={12} />}
								onClick={() => {
									if (scope === "local") {
										void switchScope("local", { force: true });
									} else {
										setAttempt(count => count + 1);
									}
								}}
								size="sm"
								variant="secondary"
							>
								{t("common.retry")}
							</Button>
						</div>
					) : loading || (!hasLoaded && sessions.length === 0) ? (
						<div className="flex items-center justify-center gap-2 py-10">
							<Spinner size="sm" />
							<span className="text-omp-xs text-(--omp-dim)">{t("sessionPicker.loading")}</span>
						</div>
					) : displayRows.length === 0 ? (
						<div className="py-10 text-center text-omp-xs text-(--omp-dim)">
							{sessions.length === 0
								? scope === "local"
									? t("sessionPicker.emptyLocal")
									: t("sessionPicker.empty")
								: t("sessionPicker.noMatch", { query })}
						</div>
					) : shouldVirtualize ? (
						<div className="relative w-full" style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
							{rowVirtualizer.getVirtualItems().map(virtualRow => {
								const row = displayRows[virtualRow.index];
								if (!row) return null;
								const { session, nested, foldedCount } = row;
								const index = virtualRow.index;
								const isContentOnly = contentOnly.has(session.path);
								return (
									<div
										key={session.path}
										data-index={index}
										ref={typeof ResizeObserver === "function" ? rowVirtualizer.measureElement : undefined}
										className="absolute top-0 left-0 w-full"
										style={{ transform: `translateY(${virtualRow.start}px)` }}
									>
										<SessionPickerRow
											anySwitching={switching !== null}
											contentSnippet={isContentOnly ? activeContentMatches.get(session.path) : undefined}
											effectiveShowPath={effectiveShowPath}
											foldedCount={foldedCount}
											index={index}
											isActive={index === activeIndex}
											isContentOnly={isContentOnly}
											isCurrent={session.id === sessionId}
											isExpanded={foldedCount > 0 && expandedFamilies.has(session.path)}
											isHeld={Boolean(session.id && heldSessionIds.has(session.id))}
											isSwitching={switching === session.path}
											listboxId={listboxId}
											nested={nested}
											onContextMenu={handleRowContextMenu}
											onCopyId={handleCopyRowId}
											onSelect={handleSelectRow}
											onToggleFamily={toggleFamily}
											session={session}
										/>
									</div>
								);
							})}
						</div>
					) : (
						displayRows.map(({ session, nested, foldedCount }, index) => {
							const isContentOnly = contentOnly.has(session.path);
							return (
								<SessionPickerRow
									key={session.path}
									anySwitching={switching !== null}
									contentSnippet={isContentOnly ? activeContentMatches.get(session.path) : undefined}
									effectiveShowPath={effectiveShowPath}
									foldedCount={foldedCount}
									index={index}
									isActive={index === activeIndex}
									isContentOnly={isContentOnly}
									isCurrent={session.id === sessionId}
									isExpanded={foldedCount > 0 && expandedFamilies.has(session.path)}
									isHeld={Boolean(session.id && heldSessionIds.has(session.id))}
									isSwitching={switching === session.path}
									listboxId={listboxId}
									nested={nested}
									onContextMenu={handleRowContextMenu}
									onCopyId={handleCopyRowId}
									onSelect={handleSelectRow}
									onToggleFamily={toggleFamily}
									session={session}
								/>
							);
						})
					)}
				</div>
			</div>
			{rowMenu && (
				<ContextMenu
					x={rowMenu.anchor.x}
					y={rowMenu.anchor.y}
					onClose={() => setRowMenu(null)}
					items={[
						{
							id: "picker-copy-id",
							label: t("sessionRef.copyId"),
							icon: Copy,
							onSelect: () => {
								const id = rowMenu.session.id;
								setRowMenu(null);
								void copySessionId(id);
							},
						},
						{
							id: "picker-insert-ref",
							label: t("sessionRef.insertInComposer"),
							icon: AtSign,
							onSelect: () => {
								const id = rowMenu.session.id;
								setRowMenu(null);
								close();
								insertSessionReference(id);
							},
						},
						{
							id: "picker-copy-link",
							label: t("sessionRef.copyLink"),
							icon: Link2,
							onSelect: () => {
								const id = rowMenu.session.id;
								setRowMenu(null);
								void copySessionLink(id);
							},
						},
					]}
				/>
			)}
		</Modal>
	);
}
