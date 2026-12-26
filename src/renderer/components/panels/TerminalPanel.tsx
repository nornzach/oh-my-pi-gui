import "@xterm/xterm/css/xterm.css";
import {
	Bot,
	ChevronDown,
	ChevronUp,
	Eraser,
	KeyRound,
	MessageSquareQuote,
	Minus,
	Plus,
	Search,
	SquareTerminal,
	X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RpcTerminalInfo } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { IS_MAC } from "../../lib/keymap";
import { scrollStripOnWheel, useActiveChipInView } from "../../lib/strip-scroll";
import { useTabsStore } from "../../stores/tabs";
import {
	closeTerminal,
	openTerminal,
	readTerminalQuoteText,
	setActiveTerminal,
	setTerminalFontSize,
	syncTerminals,
	terminalView,
	useTabTerminals,
	useTerminalsStore,
} from "../../stores/terminals";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button } from "../common";
import { PanelEmpty } from "./workspace-ui";

/** Tabs that already got their first shell, so closing every terminal does not spawn another. */
const autoOpenedTabs = new Set<string>();

function TerminalChip({
	terminal,
	active,
	onSelect,
	onClose,
}: {
	terminal: RpcTerminalInfo;
	active: boolean;
	onSelect: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const agent = terminal.kind !== "shell";
	const Icon = agent ? Bot : SquareTerminal;
	const ref = useActiveChipInView<HTMLDivElement>(active);
	const where = [terminal.title, terminal.host && `ssh ${terminal.host}`, terminal.cwd].filter(Boolean).join(" — ");
	// A session shows what it is doing: running the agent's command, or waiting for the user.
	const busy = terminal.running && (terminal.state === "busy" || terminal.state === "starting");
	const asking = terminal.running && terminal.state === "input";
	return (
		<div
			ref={ref}
			className={cx(
				"group flex h-7 max-w-44 shrink-0 items-center gap-1 rounded-md pr-0.5 pl-2 text-omp-sm",
				active ? "bg-(--omp-selected-bg) text-(--omp-text)" : "text-(--omp-muted) hover:text-(--omp-text)",
			)}
		>
			<button
				type="button"
				aria-pressed={active}
				onClick={onSelect}
				title={terminal.kind === "command" ? terminal.title : where}
				className="flex min-w-0 items-center gap-1.5"
			>
				<Icon aria-hidden="true" size={13} className={cx("shrink-0", agent && "text-(--omp-accent)")} />
				<span className={cx("truncate", !terminal.running && "text-(--omp-dim) line-through")}>
					{terminal.title}
				</span>
				{terminal.root && terminal.running && (
					<span className="shrink-0 rounded px-1 text-omp-xxs font-medium text-(--omp-error) ring-1 ring-(--omp-error)/40">
						root
					</span>
				)}
				{(busy || asking) && (
					<span
						data-session-state={terminal.state}
						role="img"
						aria-label={t(asking ? "terminal.state.input" : "terminal.state.busy")}
						title={t(asking ? "terminal.state.input" : "terminal.state.busy")}
						className={cx(
							"shrink-0",
							asking
								? "size-1.5 rounded-full bg-(--omp-warning)"
								: "omp-signal-light omp-signal-light--active text-(--omp-accent)",
						)}
					/>
				)}
			</button>
			<button
				type="button"
				aria-label={t("terminal.close")}
				title={t("terminal.close")}
				onClick={onClose}
				className="flex size-5 shrink-0 items-center justify-center rounded text-(--omp-dim) opacity-0 hover:bg-(--omp-selected-bg) hover:text-(--omp-text) group-hover:opacity-100 focus-visible:opacity-100"
			>
				<X size={12} />
			</button>
		</div>
	);
}

/** What an agent session is: the agent's shell, a question waiting on the user, a root shell. */
function SessionNotice({ terminal }: { terminal: RpcTerminalInfo }) {
	const t = useT();
	if (terminal.state === "input") {
		return (
			<p
				data-session-notice="input"
				className="shrink-0 border-b border-(--omp-border-muted) bg-(--omp-warning-dim) px-3 py-1.5 text-omp-xs text-(--omp-text)"
			>
				{t("terminal.sessionInput")}
			</p>
		);
	}
	return (
		<p className="shrink-0 border-b border-(--omp-border-muted) bg-(--omp-accent-dim) px-3 py-1.5 text-omp-xs text-(--omp-text)">
			{terminal.host ? t("terminal.sessionRemote", { host: terminal.host }) : t("terminal.session")}
			{terminal.root && <span className="text-(--omp-error)"> {t("terminal.sessionRoot")}</span>}
		</p>
	);
}

/**
 * Terminal drawer view: login shells in the tab's workspace, plus the
 * commands the agent ran with `pty: true`, which wait here for the user to
 * answer them (passwords, prompts, editors), and long-lived commands the agent
 * started with its `terminal` tool. Shells keep running while the drawer is
 * closed or another tab is in front.
 */
export function TerminalPanel() {
	const t = useT();
	const tabId = useTabsStore(state => state.activeTabId);
	const sidecarUp = useTabsStore(state => {
		const status = state.tabs.find(tab => tab.id === state.activeTabId)?.status;
		return status === "ready" || status === "running";
	});
	const { terminals, activeId } = useTabTerminals(tabId);
	const active = terminals.find(terminal => terminal.terminalId === activeId) ?? null;
	const containerRef = useRef<HTMLDivElement>(null);
	const [error, setError] = useState<string | null>(null);
	const [openingTabs, setOpeningTabs] = useState<ReadonlySet<string>>(() => new Set());
	const openingTabsRef = useRef<Set<string>>(new Set());
	const opening = Boolean(tabId && openingTabs.has(tabId));
	const activeTabIdRef = useRef(tabId);
	activeTabIdRef.current = tabId;

	// Clear stale errors when switching tabs.
	// biome-ignore lint/correctness/useExhaustiveDependencies: error belongs to the tab that failed to open a shell.
	useEffect(() => {
		setError(null);
	}, [tabId]);

	const startShell = useCallback(async (): Promise<void> => {
		if (!tabId || openingTabsRef.current.has(tabId)) return;
		const originTabId = tabId;
		openingTabsRef.current.add(originTabId);
		setOpeningTabs(new Set(openingTabsRef.current));
		setError(null);
		try {
			await openTerminal(originTabId);
		} catch (err) {
			if (activeTabIdRef.current === originTabId) setError(describeError(err));
		} finally {
			openingTabsRef.current.delete(originTabId);
			setOpeningTabs(new Set(openingTabsRef.current));
		}
	}, [tabId]);

	// Adopt terminals that started before this window loaded, then give a tab
	// its first shell the first time the user looks at its terminal.
	useEffect(() => {
		if (!tabId || !sidecarUp) return;
		let cancelled = false;
		void syncTerminals(tabId).then(async () => {
			if (cancelled || autoOpenedTabs.has(tabId)) return;
			const existing = useTerminalsStore.getState().byTab[tabId]?.terminals.length ?? 0;
			if (existing > 0) {
				autoOpenedTabs.add(tabId);
				return;
			}
			if (openingTabsRef.current.has(tabId)) return;
			autoOpenedTabs.add(tabId);
			await startShell();
		});
		return () => {
			cancelled = true;
		};
	}, [tabId, sidecarUp, startShell]);

	const viewReady = useTerminalsStore(state =>
		Boolean(state.viewVersion >= 0 && tabId && activeId && terminalView(tabId, activeId)),
	);

	// Show the active terminal's xterm and keep it sized to the drawer.
	useLayoutEffect(() => {
		const container = containerRef.current;
		if (!tabId || !activeId || !container || !viewReady) return;
		const view = terminalView(tabId, activeId);
		if (!view) return;
		container.appendChild(view.host);
		if (!view.opened) {
			view.term.open(view.host);
			view.opened = true;
		}
		const fitToContainer = (): void => {
			if (container.clientWidth === 0 || container.clientHeight === 0) return;
			try {
				view.fit.fit();
			} catch {
				// xterm measures fonts on first paint; the next resize fits it.
			}
		};
		fitToContainer();
		view.term.focus();
		const observer = new ResizeObserver(fitToContainer);
		observer.observe(container);
		return () => {
			observer.disconnect();
			view.host.remove();
		};
	}, [tabId, activeId, viewReady]);

	const [searchOpen, setSearchOpen] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const fontSize = useTerminalsStore(state => state.fontSize);
	const searchInputRef = useRef<HTMLInputElement>(null);
	const searchStateRef = useRef({ open: searchOpen, query: searchQuery });
	searchStateRef.current = { open: searchOpen, query: searchQuery };

	const closeSearch = useCallback(() => {
		setSearchOpen(false);
		if (tabId && activeId) {
			const view = terminalView(tabId, activeId);
			view?.search.clearDecorations();
			view?.term.focus();
		}
	}, [tabId, activeId]);

	const runSearch = useCallback(
		(direction: "next" | "prev") => {
			if (!tabId || !activeId || !searchQuery) return;
			const view = terminalView(tabId, activeId);
			if (!view) return;
			if (direction === "prev") view.search.findPrevious(searchQuery);
			else view.search.findNext(searchQuery);
		},
		[tabId, activeId, searchQuery],
	);

	// Clear search decorations on the previous terminal when switching terminals or unmounting,
	// and re-apply an active query to the newly selected terminal.
	useEffect(() => {
		if (!tabId || !activeId) return;
		if (searchStateRef.current.open && searchStateRef.current.query) {
			terminalView(tabId, activeId)?.search.findNext(searchStateRef.current.query, { incremental: true });
		}
		return () => {
			terminalView(tabId, activeId)?.search.clearDecorations();
		};
	}, [tabId, activeId]);

	// Handle Edit -> Find / Find Next / Find Previous routed from the main menu.
	useEffect(() => {
		const onTerminalFind = (event: Event) => {
			if (!active) return;
			const command = (event as CustomEvent<"find" | "next" | "previous">).detail;
			if (command === "find") {
				setSearchOpen(true);
				requestAnimationFrame(() => searchInputRef.current?.select());
			} else if (command === "next") {
				if (searchStateRef.current.open && searchStateRef.current.query) {
					runSearch("next");
				} else {
					setSearchOpen(true);
					requestAnimationFrame(() => searchInputRef.current?.select());
				}
			} else if (command === "previous") {
				if (searchStateRef.current.open && searchStateRef.current.query) {
					runSearch("prev");
				} else {
					setSearchOpen(true);
					requestAnimationFrame(() => searchInputRef.current?.select());
				}
			}
		};
		window.addEventListener("omp:terminal-find", onTerminalFind);
		return () => window.removeEventListener("omp:terminal-find", onTerminalFind);
	}, [active, runSearch]);

	const quoteToComposer = useCallback(() => {
		if (!tabId || !activeId) return;
		const snippet = readTerminalQuoteText(tabId, activeId);
		if (!snippet) {
			toast({ variant: "info", message: t("terminal.quoteEmpty") });
			return;
		}
		let fenceLen = 3;
		for (const match of snippet.matchAll(/`+/g)) {
			if (match[0].length >= fenceLen) fenceLen = match[0].length + 1;
		}
		const fence = "`".repeat(fenceLen);
		const block = `${fence}\n${snippet}\n${fence}`;
		window.dispatchEvent(new CustomEvent("omp:insert-mention", { detail: { rawText: block, tabId } }));
		toast({ variant: "success", message: t("terminal.quotedToChat"), durationMs: 1500 });
	}, [tabId, activeId, t]);

	const clearBuffer = useCallback(() => {
		if (!tabId || !activeId) return;
		const view = terminalView(tabId, activeId);
		view?.term.clear();
		view?.term.focus();
	}, [tabId, activeId]);

	const changeFontSize = useCallback((delta: number) => {
		setTerminalFontSize(useTerminalsStore.getState().fontSize + delta);
	}, []);

	return (
		<div
			data-terminal-panel=""
			className="flex h-full flex-col"
			onKeyDown={event => {
				const findMod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
				if (findMod && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f" && active) {
					event.preventDefault();
					event.stopPropagation();
					setSearchOpen(true);
					requestAnimationFrame(() => searchInputRef.current?.select());
				}
			}}
		>
			<span className="sr-only">{t("panel.tabs.terminal")}</span>
			<div
				onWheel={scrollStripOnWheel}
				className="omp-tab-scroller flex h-11 shrink-0 items-center gap-1 overflow-x-auto border-b border-(--omp-border-muted) px-2"
			>
				{tabId &&
					terminals.map(terminal => (
						<TerminalChip
							key={terminal.terminalId}
							terminal={terminal}
							active={terminal.terminalId === activeId}
							onSelect={() => setActiveTerminal(tabId, terminal.terminalId)}
							onClose={() => void closeTerminal(tabId, terminal.terminalId)}
						/>
					))}
				<button
					type="button"
					aria-label={t("terminal.new")}
					title={t("terminal.new")}
					disabled={!sidecarUp || opening}
					onClick={() => void startShell()}
					className="omp-pressable ml-0.5 flex size-7 shrink-0 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-40"
				>
					<Plus size={15} />
				</button>
				<div className="ml-auto flex shrink-0 items-center gap-0.5">
					{active && (
						<>
							<button
								type="button"
								aria-label={t("terminal.search")}
								title={t("terminal.search")}
								aria-pressed={searchOpen}
								onClick={() => {
									if (searchOpen) {
										closeSearch();
									} else {
										setSearchOpen(true);
										requestAnimationFrame(() => searchInputRef.current?.focus());
									}
								}}
								className={cx(
									"omp-pressable flex size-7 shrink-0 items-center justify-center rounded-md hover:bg-(--omp-selected-bg) hover:text-(--omp-text)",
									searchOpen ? "bg-(--omp-selected-bg) text-(--omp-accent)" : "text-(--omp-muted)",
								)}
							>
								<Search size={13} />
							</button>
							<button
								type="button"
								aria-label={t("terminal.quoteToChat")}
								title={t("terminal.quoteToChat")}
								onClick={quoteToComposer}
								className="omp-pressable flex size-7 shrink-0 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								<MessageSquareQuote size={13} />
							</button>
							<button
								type="button"
								aria-label={t("terminal.clear")}
								title={t("terminal.clear")}
								onClick={clearBuffer}
								className="omp-pressable flex size-7 shrink-0 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
							>
								<Eraser size={13} />
							</button>
							<button
								type="button"
								aria-label={t("terminal.fontSmaller")}
								title={`${t("terminal.fontSmaller")} (${fontSize}px)`}
								disabled={fontSize <= 9}
								onClick={() => changeFontSize(-1)}
								className="omp-pressable flex size-6 shrink-0 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-40"
							>
								<Minus size={11} />
							</button>
							<button
								type="button"
								aria-label={t("terminal.fontLarger")}
								title={`${t("terminal.fontLarger")} (${fontSize}px)`}
								disabled={fontSize >= 24}
								onClick={() => changeFontSize(1)}
								className="omp-pressable flex size-6 shrink-0 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-40"
							>
								<Plus size={11} />
							</button>
						</>
					)}
					<button
						type="button"
						aria-label={t("cmd.ssh")}
						title={t("cmd.ssh")}
						onClick={() => useUiStore.getState().openSettings("ssh")}
						className="omp-pressable flex size-7 shrink-0 items-center justify-center rounded-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<KeyRound size={14} />
					</button>
				</div>
			</div>
			{searchOpen && active && (
				<div className="flex shrink-0 items-center gap-1.5 border-b border-(--omp-border-muted) bg-(--omp-bg-elevated) px-2.5 py-1">
					<Search size={12} className="shrink-0 text-(--omp-dim)" />
					<input
						ref={searchInputRef}
						type="text"
						value={searchQuery}
						placeholder={t("terminal.searchPlaceholder")}
						onChange={event => {
							const value = event.target.value;
							setSearchQuery(value);
							if (!tabId || !activeId) return;
							const view = terminalView(tabId, activeId);
							if (!view) return;
							if (value) view.search.findNext(value, { incremental: true });
							else view.search.clearDecorations();
						}}
						onKeyDown={event => {
							if (isImeKeyEvent(event)) return;
							if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								closeSearch();
							} else if (event.key === "Enter") {
								event.preventDefault();
								runSearch(event.shiftKey ? "prev" : "next");
							}
						}}
						className="min-w-0 flex-1 bg-transparent text-omp-xs text-(--omp-text) outline-none placeholder:text-(--omp-dim)"
					/>
					<button
						type="button"
						aria-label={t("find.previous")}
						onClick={() => runSearch("prev")}
						className="omp-pressable flex size-6 items-center justify-center rounded text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<ChevronUp size={13} />
					</button>
					<button
						type="button"
						aria-label={t("find.next")}
						onClick={() => runSearch("next")}
						className="omp-pressable flex size-6 items-center justify-center rounded text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<ChevronDown size={13} />
					</button>
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={closeSearch}
						className="omp-pressable flex size-6 items-center justify-center rounded text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<X size={13} />
					</button>
				</div>
			)}
			{active?.kind === "session" && active.running ? (
				<SessionNotice terminal={active} />
			) : (
				active?.kind !== "shell" &&
				active?.running && (
					<p className="shrink-0 border-b border-(--omp-border-muted) bg-(--omp-accent-dim) px-3 py-1.5 text-omp-xs text-(--omp-text)">
						{t(active.kind === "command" ? "terminal.agentWaiting" : "terminal.agentBackground")}
					</p>
				)
			)}
			{error && (
				<p className="shrink-0 border-b border-(--omp-border-muted) bg-(--omp-error-dim) px-3 py-1.5 text-omp-xs text-(--omp-error)">
					{t("terminal.openFailed", { error })}
				</p>
			)}
			{active ? (
				<div className="omp-terminal-viewport min-h-0 flex-1 bg-(--omp-code-bg) py-1.5 pl-2" ref={containerRef} />
			) : (
				<div className="min-h-0 flex-1 overflow-auto">
					<PanelEmpty
						icon={SquareTerminal}
						title={sidecarUp ? t("terminal.emptyTitle") : t("terminal.unavailableTitle")}
						hint={sidecarUp ? t("terminal.emptyHint") : t("terminal.unavailableHint")}
						action={
							sidecarUp ? (
								<Button size="sm" variant="secondary" onClick={() => void startShell()} disabled={opening}>
									{t("terminal.new")}
								</Button>
							) : undefined
						}
					/>
				</div>
			)}
		</div>
	);
}
