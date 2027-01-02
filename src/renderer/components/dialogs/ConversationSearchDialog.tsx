/**
 * ⇧⌘F conversation search: finds what you or omp said in any session — never
 * tool output — and opens the session at that message. Results are grouped by
 * session, newest activity first; matches are highlighted in a one-line snippet.
 */
import {
	ArrowDownWideNarrow,
	ArrowUpNarrowWide,
	CaseSensitive,
	History,
	MessageSquare,
	Regex,
	Search,
	Sparkles,
	User,
} from "lucide-react";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type {
	ConversationSearchResponse,
	ConversationSearchResult,
	ConversationSearchSort,
} from "../../../shared/ipc-types";
import {
	type FlatHit,
	flattenHits,
	loadRecentSearches,
	openConversationHit,
	rememberSearch,
	snippetParts,
} from "../../lib/conversation-search";
import { basename, cx, formatClock, formatTimeAgo } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { formatPlatformShortcutText } from "../../lib/keymap";
import { useSessionStore } from "../../stores/session";
import { folderMembership, orderedFolders, useSessionFolders } from "../../stores/session-folders";
import { useSidebarPrefs } from "../../stores/sidebar-prefs";
import { useUiStore } from "../../stores/ui";
import { Kbd, kbdClass, Spinner } from "../common";
import {
	DIALOG_OVERLAY_Z,
	handOffRestoreTarget,
	hasBlockingPopup,
	isTopmostDialog,
	registerDialogLayer,
	trapDialogTab,
} from "../common/dialog-layer";

type Scope = "project" | "all";

const SCOPE_KEY = "omp.conversationSearch.scope";
const CASE_SENSITIVE_KEY = "omp.conversationSearch.caseSensitive";
const REGEX_KEY = "omp.conversationSearch.regex";
const SORT_KEY = "omp.conversationSearch.sort";
/** Typing pause before a search goes out. */
const DEBOUNCE_MS = 140;
/** How often an answer given mid-indexing is asked again. */
const INDEXING_POLL_MS = 700;
/** The input spinner only shows for searches slower than this. */
const SPINNER_DELAY_MS = 180;

function loadScope(): Scope {
	try {
		return localStorage.getItem(SCOPE_KEY) === "all" ? "all" : "project";
	} catch {
		return "project";
	}
}

function saveScope(scope: Scope): void {
	try {
		localStorage.setItem(SCOPE_KEY, scope);
	} catch {
		// Storage unavailable — the scope resets next time.
	}
}

function loadFlag(key: string): boolean {
	try {
		return localStorage.getItem(key) === "1";
	} catch {
		return false;
	}
}

function saveFlag(key: string, value: boolean): void {
	try {
		localStorage.setItem(key, value ? "1" : "0");
	} catch {
		// Storage unavailable — option resets next time.
	}
}

function loadSort(): ConversationSearchSort {
	try {
		return localStorage.getItem(SORT_KEY) === "oldest" ? "oldest" : "newest";
	} catch {
		return "newest";
	}
}

function saveSort(sort: ConversationSearchSort): void {
	try {
		localStorage.setItem(SORT_KEY, sort);
	} catch {
		// Storage unavailable — sort resets next time.
	}
}

/** Strip V8's English "Invalid regular expression: /…/: " prefix for cleaner inline hints. */
function formatRegexError(message: string): string {
	const stripped = message.replace(/^Invalid regular expression:\s*\/.*\/[a-z]*:\s*/i, "").trim();
	return stripped || message;
}

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

export function ConversationSearchDialog() {
	const open = useUiStore(state => state.conversationSearchOpen);
	if (!open) return null;
	return <SearchPanel />;
}

function SearchPanel() {
	const t = useT();
	const close = useUiStore(state => state.closeConversationSearch);
	const cwd = useSessionStore(state => state.cwd) || null;
	const aliases = useSidebarPrefs(state => state.groupAliases);

	const [query, setQuery] = useState("");
	const [scope, setScope] = useState<Scope>(loadScope);
	const [caseSensitive, setCaseSensitive] = useState<boolean>(() => loadFlag(CASE_SENSITIVE_KEY));
	const [regex, setRegex] = useState<boolean>(() => loadFlag(REGEX_KEY));
	const [sort, setSort] = useState<ConversationSearchSort>(loadSort);
	const [response, setResponse] = useState<ConversationSearchResponse | null>(null);
	/** The query, scope, and options the shown response answers. */
	const [answered, setAnswered] = useState<{
		query: string;
		project: string | null;
		caseSensitive: boolean;
		regex: boolean;
		sort: ConversationSearchSort;
	} | null>(null);
	const [retry, setRetry] = useState(0);
	const [failed, setFailed] = useState(false);
	const [slow, setSlow] = useState(false);
	const [activeIndex, setActiveIndex] = useState(0);
	const [recent] = useState<string[]>(loadRecentSearches);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const dialogRef = useRef<HTMLDivElement>(null);
	const seq = useRef(0);
	const lastEmptyFetchKey = useRef<string | null>(null);

	const effectiveScope: Scope = cwd ? scope : "all";
	const hasQuery = query.trim().length > 0;
	// Preserve meaningful leading/trailing spaces when searching with regex.
	const effectiveQuery = hasQuery ? (regex ? query : query.trim()) : "";
	const project = effectiveScope === "project" ? cwd : null;
	const stale =
		hasQuery &&
		!failed &&
		(answered?.query !== effectiveQuery ||
			answered.project !== project ||
			answered.caseSensitive !== caseSensitive ||
			answered.regex !== regex ||
			answered.sort !== sort);

	const closeRef = useRef(close);
	closeRef.current = close;

	// Dialog layer, focus in on open and back out on close, Tab kept inside.
	useEffect(() => {
		const panel = dialogRef.current;
		const unregister = registerDialogLayer(panel);
		const restoreFocus = handOffRestoreTarget(
			panel,
			document.activeElement instanceof HTMLElement ? document.activeElement : null,
		);
		let cancelled = false;
		const rafId = requestAnimationFrame(() => {
			if (!cancelled) inputRef.current?.focus();
		});
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event) || !isTopmostDialog(panel)) return;
			if (event.key === "Escape") {
				if ((event.target as Partial<Element> | null)?.closest?.("[data-owns-escape]")) return;
				if (hasBlockingPopup(panel)) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				event.stopPropagation();
				closeRef.current();
				return;
			}
			trapDialogTab(event, panel);
		};
		document.addEventListener("keydown", onKey, true);
		return () => {
			cancelled = true;
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
			document.removeEventListener("keydown", onKey, true);
			const wasTop = isTopmostDialog(panel);
			unregister();
			if (wasTop) restoreFocus?.focus();
		};
	}, []);

	// Search as you type; an answer given while sessions are still being read is
	// asked again until the index has caught up. An empty query asks only how
	// much is searchable, so the footer says so from the moment the dialog opens.
	useEffect(() => {
		if (!hasQuery) {
			const emptyKey = `${project ?? ""}:${retry}`;
			if (lastEmptyFetchKey.current === emptyKey) {
				setFailed(false);
				setSlow(false);
				return;
			}
			lastEmptyFetchKey.current = emptyKey;
		} else {
			lastEmptyFetchKey.current = null;
		}
		const mine = ++seq.current;
		let poll: number | undefined;
		let spinner: number | undefined;
		setFailed(false);
		if (hasQuery) {
			spinner = window.setTimeout(() => {
				if (mine === seq.current) setSlow(true);
			}, SPINNER_DELAY_MS);
		} else {
			setSlow(false);
		}
		const run = () => {
			const searchOptions =
				hasQuery && (caseSensitive || regex || sort !== "newest") ? { caseSensitive, regex, sort } : undefined;
			const request = searchOptions
				? window.omp.sessions.searchConversations(effectiveQuery, project, searchOptions)
				: window.omp.sessions.searchConversations(effectiveQuery, project);
			request
				.then(next => {
					if (mine !== seq.current) return;
					clearTimeout(spinner);
					setResponse(next);
					setAnswered({ query: effectiveQuery, project, caseSensitive, regex, sort });
					setFailed(false);
					setSlow(false);
					if (next.indexing && !next.regexError) poll = window.setTimeout(run, INDEXING_POLL_MS);
				})
				.catch(() => {
					if (mine !== seq.current) return;
					clearTimeout(spinner);
					setFailed(hasQuery);
					setSlow(false);
				});
		};
		const debounce = window.setTimeout(run, hasQuery ? DEBOUNCE_MS : 0);
		return () => {
			seq.current++;
			clearTimeout(debounce);
			clearTimeout(spinner);
			clearTimeout(poll);
		};
	}, [effectiveQuery, hasQuery, project, caseSensitive, regex, sort, retry]);

	// Results only ever answer the query on screen; an empty query lists recents.
	const results = hasQuery ? (response?.results ?? []) : [];
	const hits = useMemo(() => flattenHits(results), [results]);
	const showingRecent = !hasQuery && recent.length > 0;
	const itemCount = hasQuery ? hits.length : recent.length;

	// A new question starts at the top; a re-ask while indexing keeps the place.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset only when what is being answered changes
	useEffect(() => {
		setActiveIndex(0);
	}, [answered?.query, answered?.project, answered?.caseSensitive, answered?.regex, answered?.sort, showingRecent]);
	useEffect(() => {
		setActiveIndex(current => Math.min(current, Math.max(0, itemCount - 1)));
	}, [itemCount]);
	useEffect(() => {
		listRef.current?.querySelector(`[data-search-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
	}, [activeIndex]);

	const changeScope = (next: Scope) => {
		setScope(next);
		saveScope(next);
	};

	const toggleCaseSensitive = () => {
		setCaseSensitive(prev => {
			const next = !prev;
			saveFlag(CASE_SENSITIVE_KEY, next);
			return next;
		});
	};

	const toggleRegex = () => {
		setRegex(prev => {
			const next = !prev;
			saveFlag(REGEX_KEY, next);
			return next;
		});
	};

	const toggleSort = () => {
		setSort(prev => {
			const next: ConversationSearchSort = prev === "newest" ? "oldest" : "newest";
			saveSort(next);
			return next;
		});
	};

	const folders = useSessionFolders(state => state.folders);
	const activeFolder = useSessionFolders(state => state.active);
	const [folderChoices, setFolderChoices] = useState<Record<string, string>>({});
	const folderPaths = useMemo(
		() => new Map(orderedFolders(folders).map(({ folder, path }) => [folder.id, path])),
		[folders],
	);
	const membership = folderMembership(folders);
	const openHit = useCallback(
		(item: FlatHit, newTab: boolean) => {
			if (stale || failed || response?.regexError) return;
			// Saved before closing: the dialog unmounts with it.
			rememberSearch(recent, effectiveQuery);
			close();
			openConversationHit(item, { newTab, currentCwd: cwd, folderId: folderChoices[item.result.path] });
		},
		[close, cwd, effectiveQuery, folderChoices, recent, stale, failed, response?.regexError],
	);

	const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (event.defaultPrevented || isImeKeyEvent(event)) return;
		if ((event.target as HTMLElement | null)?.tagName === "SELECT" && event.key !== "Escape") return;
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				setActiveIndex(current => Math.min(current + 1, Math.max(0, itemCount - 1)));
				return;
			case "ArrowUp":
				event.preventDefault();
				setActiveIndex(current => Math.max(current - 1, 0));
				return;
			case "Enter": {
				// A focused button activates itself; only the input's Enter picks the selection.
				if (event.target !== inputRef.current) return;
				event.preventDefault();
				if (!hasQuery) {
					const pick = recent[activeIndex];
					if (pick) setQuery(pick);
					return;
				}
				const item = hits[activeIndex];
				if (item) openHit(item, event.metaKey || event.ctrlKey);
				return;
			}
			case "Escape":
				if (!isTopmostDialog(dialogRef.current)) return;
				if ((event.target as Partial<Element> | null)?.closest?.("[data-owns-escape]")) return;
				if (hasBlockingPopup(dialogRef.current)) return;
				event.preventDefault();
				event.stopPropagation?.();
				close();
				return;
		}
	};

	const projectName = (path: string) => aliases[path] ?? (basename(path) || path);
	const indexing = response?.indexing ?? null;

	let flatIndex = -1;
	const renderHit = (item: FlatHit) => {
		flatIndex++;
		const index = flatIndex;
		const active = index === activeIndex;
		const RoleIcon = item.hit.role === "user" ? User : Sparkles;
		return (
			<button
				className={cx(
					"group flex w-full items-start gap-2.5 rounded-md px-2.5 py-1.5 text-left transition-colors",
					active ? "bg-(--omp-selected-bg)" : "hover:bg-(--omp-bg-tertiary)",
				)}
				data-search-index={index}
				disabled={stale || failed}
				key={`${item.result.path}:${item.hit.entryId}`}
				onClick={(event: ReactMouseEvent) => openHit(item, event.metaKey || event.ctrlKey)}
				onMouseMove={() => setActiveIndex(index)}
				title={formatPlatformShortcutText(t("search.openHint"))}
				type="button"
			>
				<span
					aria-label={item.hit.role === "user" ? t("search.role.user") : t("search.role.assistant")}
					className={cx(
						"mt-0.5 flex size-4 shrink-0 items-center justify-center",
						item.hit.role === "user" ? "text-(--omp-muted)" : "text-(--omp-accent)",
					)}
					role="img"
				>
					<RoleIcon size={12} />
				</span>
				<span className="min-w-0 flex-1 truncate text-omp-sm leading-5 text-(--omp-text)">
					{snippetParts(item.hit.snippet).map((part, partIndex) =>
						part.match ? (
							<mark className="omp-hl" key={partIndex}>
								{part.text}
							</mark>
						) : (
							<span key={partIndex}>{part.text}</span>
						),
					)}
				</span>
				{item.hit.timestamp > 0 && (
					<span className="mt-0.5 shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)">
						{formatClock(item.hit.timestamp)}
					</span>
				)}
			</button>
		);
	};

	const renderSession = (result: ConversationSearchResult) => {
		const memberships = membership.get(result.path) ?? [];
		return (
			<section className="mb-1.5" key={result.path}>
				<div className="flex items-center gap-1.5 px-2.5 pt-2 pb-0.5">
					{result.kind === "chat" && <MessageSquare className="shrink-0 text-(--omp-dim)" size={11} />}
					<span className="min-w-0 truncate text-omp-xs font-semibold text-(--omp-text-secondary)">
						{result.title ?? t("search.untitled")}
					</span>
					{effectiveScope === "all" && result.cwd && (
						<span className="min-w-0 shrink truncate text-omp-xxs text-(--omp-dim)" title={result.cwd}>
							{projectName(result.cwd)}
						</span>
					)}
					{memberships.length > 1 ? (
						<select
							aria-label={t("folders.searchPath")}
							className="max-w-[35%] truncate rounded border border-(--omp-border) bg-(--omp-bg-elevated) px-1 text-omp-xxs text-(--omp-muted)"
							value={
								folderChoices[result.path] ??
								(memberships.includes(activeFolder) ? activeFolder : memberships[0])
							}
							onChange={event => setFolderChoices({ ...folderChoices, [result.path]: event.target.value })}
						>
							{memberships.map(id => (
								<option key={id} value={id}>
									{folderPaths.get(id)}
								</option>
							))}
						</select>
					) : (
						memberships[0] && (
							<span
								className="max-w-[35%] truncate text-omp-xxs text-(--omp-dim)"
								title={folderPaths.get(memberships[0])}
							>
								{folderPaths.get(memberships[0])}
							</span>
						)
					)}
					<span className="ml-auto shrink-0 text-omp-xxs text-(--omp-dim)">
						{Number.isFinite(result.modified) ? formatTimeAgo(new Date(result.modified).toISOString()) : ""}
					</span>
				</div>
				{result.hits.map(hit => renderHit({ result, hit }))}
				{result.more > 0 && (
					<div className="px-2.5 pb-0.5 pl-9 text-omp-xxs text-(--omp-dim)">
						{t("search.more", { count: result.more, plural: result.more === 1 ? "" : "es" })}
					</div>
				)}
			</section>
		);
	};

	const body = (() => {
		if (failed)
			return (
				<EmptyState
					title={t("search.failed")}
					action={{ label: t("common.retry"), run: () => setRetry(value => value + 1) }}
				/>
			);
		if (response?.unavailable) {
			return <EmptyState title={t("search.unavailable")} detail={t("search.unavailableDetail")} />;
		}
		if (!hasQuery) {
			if (recent.length === 0)
				return (
					<EmptyState
						title={t("search.emptyTitle")}
						detail={regex ? t("search.emptyDetailRegex") : t("search.emptyDetail")}
					/>
				);
			return (
				<div>
					<div className="px-2.5 pt-1.5 pb-0.5 text-omp-xxs font-semibold text-(--omp-dim)">
						{t("search.recent")}
					</div>
					{recent.map((item, index) => (
						<button
							className={cx(
								"flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-omp-sm text-(--omp-text) transition-colors",
								index === activeIndex ? "bg-(--omp-selected-bg)" : "hover:bg-(--omp-bg-tertiary)",
							)}
							data-search-index={index}
							key={item}
							onClick={() => {
								setQuery(item);
								inputRef.current?.focus();
							}}
							onMouseMove={() => setActiveIndex(index)}
							type="button"
						>
							<History className="shrink-0 text-(--omp-dim)" size={12} />
							<span className="truncate">{item}</span>
						</button>
					))}
				</div>
			);
		}
		if (!response) return null;
		if (response.regexError) {
			return (
				<EmptyState title={t("search.invalidRegex")} detail={formatRegexError(response.regexError)} tone="error" />
			);
		}
		if (results.length === 0) {
			if (stale && !answered?.query) return null;
			return (
				<EmptyState
					title={t("search.noMatch", { query: stale ? (answered?.query ?? effectiveQuery) : effectiveQuery })}
					detail={
						indexing
							? t("search.noMatchIndexing")
							: regex
								? t("search.noMatchRegexDetail")
								: t("search.noMatchDetail")
					}
					action={
						effectiveScope === "project" && !indexing && !stale
							? { label: t("search.tryAll"), run: () => changeScope("all") }
							: undefined
					}
				/>
			);
		}
		return results.map(renderSession);
	})();

	const optionButton =
		"flex h-6 w-6 shrink-0 items-center justify-center rounded border border-(--omp-border-muted) text-(--omp-dim) transition-colors hover:text-(--omp-text)";
	const activeOption = "border-(--omp-border-accent) bg-(--omp-selected-bg) text-(--omp-accent)";
	const shortcutMod = isMac ? "⌘" : "Ctrl";
	return createPortal(
		<div
			className={`omp-dialog-overlay omp-fade-in fixed inset-0 ${DIALOG_OVERLAY_Z} flex items-start justify-center bg-[var(--omp-overlay-bg)] p-4 pt-[12dvh]`}
			onMouseDown={event => {
				if (event.target === event.currentTarget) close();
			}}
			role="presentation"
		>
			<div
				aria-label={t("search.title")}
				aria-modal="true"
				className="omp-dialog-panel omp-dialog-size-picker flex flex-col overflow-hidden rounded-[14px] border border-(--omp-modal-border) bg-(--omp-modal-bg) shadow-(--omp-shadow-lg)"
				onKeyDown={onKeyDown}
				ref={dialogRef}
				role="dialog"
			>
				<div className="flex flex-wrap items-center gap-2 border-b border-(--omp-border-muted) px-3.5 py-2.5">
					<div className="flex min-w-[12rem] flex-1 items-center gap-2">
						{slow ? <Spinner size="sm" /> : <Search className="shrink-0 text-(--omp-dim)" size={14} />}
						<input
							aria-label={t("search.title")}
							className="min-w-0 flex-1 bg-transparent text-omp-md text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none"
							onChange={event => setQuery(event.target.value)}
							placeholder={regex ? t("search.placeholderRegex") : t("search.placeholder")}
							ref={inputRef}
							spellCheck={false}
							value={query}
						/>
					</div>
					<div className="ml-auto flex shrink-0 items-center gap-1.5">
						<div className="flex shrink-0 items-center gap-1" role="group" aria-label={t("search.options")}>
							<button
								aria-label={t("search.caseSensitive")}
								aria-pressed={caseSensitive}
								className={cx(optionButton, caseSensitive && activeOption)}
								onClick={toggleCaseSensitive}
								onMouseDown={event => event.preventDefault()}
								title={t("search.caseSensitive")}
								type="button"
							>
								<CaseSensitive size={13} />
							</button>
							<button
								aria-label={t("search.regex")}
								aria-pressed={regex}
								className={cx(optionButton, regex && activeOption)}
								onClick={toggleRegex}
								onMouseDown={event => event.preventDefault()}
								title={t("search.regex")}
								type="button"
							>
								<Regex size={13} />
							</button>
							<button
								aria-label={t("search.sort.oldest")}
								aria-pressed={sort === "oldest"}
								className={cx(optionButton, sort === "oldest" && activeOption)}
								onClick={toggleSort}
								onMouseDown={event => event.preventDefault()}
								title={t("search.sort.oldest")}
								type="button"
							>
								{sort === "newest" ? <ArrowDownWideNarrow size={13} /> : <ArrowUpNarrowWide size={13} />}
							</button>
						</div>
						<div
							aria-label={t("search.scope")}
							className="flex shrink-0 items-center rounded-md border border-(--omp-border-muted) p-0.5"
							role="group"
						>
							{(["project", "all"] as const).map(option => (
								<button
									aria-pressed={effectiveScope === option}
									className={cx(
										"rounded px-2 py-0.5 text-omp-xs transition-colors disabled:opacity-45",
										effectiveScope === option
											? "bg-(--omp-selected-bg) font-medium text-(--omp-text)"
											: "text-(--omp-muted) hover:text-(--omp-text)",
									)}
									disabled={option === "project" && !cwd}
									key={option}
									onClick={() => changeScope(option)}
									onMouseDown={event => event.preventDefault()}
									title={option === "project" && cwd ? cwd : undefined}
									type="button"
								>
									{option === "project" ? t("search.scope.project") : t("search.scope.all")}
								</button>
							))}
						</div>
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
				</div>
				<div
					aria-busy={stale || slow}
					className={cx(
						"omp-command-list min-h-0 overflow-y-auto p-1.5 transition-opacity",
						stale && "opacity-60",
					)}
					ref={listRef}
				>
					{body}
				</div>
				<div className="flex items-center gap-3 border-t border-(--omp-border-muted) px-3.5 py-2 text-omp-xxs text-(--omp-dim)">
					<span className="flex min-w-0 items-center gap-1.5 truncate">
						<Kbd>↵</Kbd>
						{t("search.footer.open")}
						<span aria-hidden>·</span>
						<Kbd>{`${shortcutMod}↵`}</Kbd>
						{t("search.footer.newTab")}
					</span>
					<span className="ml-auto flex shrink-0 items-center gap-2 tabular-nums">
						{response?.truncated && hasQuery && !stale && (
							<span className="text-(--omp-warning)">{t("search.truncated")}</span>
						)}
						{indexing ? (
							<>
								<Spinner size="sm" />
								{t("search.indexing", { done: indexing.done, total: indexing.total })}
							</>
						) : response && !response.unavailable ? (
							t("search.indexed", {
								count: response.indexed,
								plural: response.indexed === 1 ? "" : "s",
							})
						) : null}
					</span>
				</div>
			</div>
		</div>,
		document.body,
	);
}

function EmptyState({
	title,
	detail,
	action,
	tone = "default",
}: {
	title: string;
	detail?: string;
	action?: { label: string; run: () => void };
	tone?: "default" | "error";
}) {
	return (
		<div
			className="flex flex-col items-center gap-1 px-6 py-9 text-center"
			role={tone === "error" ? "alert" : undefined}
		>
			<div
				className={cx(
					"text-omp-sm font-medium",
					tone === "error" ? "text-(--omp-error)" : "text-(--omp-text-secondary)",
				)}
			>
				{title}
			</div>
			{detail && <div className="max-w-sm text-omp-xs leading-relaxed text-(--omp-dim)">{detail}</div>}
			{action && (
				<button
					className="mt-2 rounded-md border border-(--omp-border-muted) px-2.5 py-1 text-omp-xs text-(--omp-text) transition-colors hover:bg-(--omp-bg-tertiary)"
					onClick={action.run}
					type="button"
				>
					{action.label}
				</button>
			)}
		</div>
	);
}
