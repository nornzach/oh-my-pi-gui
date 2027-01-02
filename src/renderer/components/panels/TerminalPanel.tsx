import "@xterm/xterm/css/xterm.css";
import {
	Bot,
	Check,
	ChevronDown,
	ChevronUp,
	Eraser,
	FolderOpen,
	KeyRound,
	MessageSquareQuote,
	Minus,
	Pin,
	Plus,
	RotateCcw,
	Search,
	SquareTerminal,
	X,
} from "lucide-react";
import {
	type MouseEvent as ReactMouseEvent,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { TerminalShellOption } from "../../../shared/ipc-types";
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
	ensureDefaultTerminalShellLoaded,
	openTerminal,
	readTerminalQuoteText,
	setActiveTerminal,
	setDefaultTerminalShell,
	setTerminalFontSize,
	switchTerminalShell,
	syncTerminals,
	terminalView,
	useTabTerminals,
	useTerminalsStore,
} from "../../stores/terminals";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Modal } from "../common";
import { ContextMenu, type ContextMenuItem } from "../common/ContextMenu";
import { PanelEmpty } from "./workspace-ui";

/** Tabs that already got their first shell, so closing every terminal does not spawn another. */
const autoOpenedTabs = new Set<string>();
/** Remember the shell executable used to spawn each terminal so Restart re-spawns the same shell. */
const shellPathsByTerminal = new Map<string, string>();
const terminalShellKey = (tabId: string, terminalId: string) => `${tabId}\u0000${terminalId}`;

function isWindowsPath(filePath: string): boolean {
	return /^[a-zA-Z]:[\\/]/.test(filePath);
}

function sameShellPath(a: string | null | undefined, b: string | null | undefined): boolean {
	if (!a || !b) return false;
	if (isWindowsPath(a) || isWindowsPath(b)) {
		return a.replace(/\//g, "\\").toLowerCase() === b.replace(/\//g, "\\").toLowerCase();
	}
	return a === b;
}

function shellBaseName(filePath: string): string {
	return filePath.split(/[\\/]/).pop() || filePath;
}

function shellDisplayName(shellPath: string, options: readonly TerminalShellOption[]): string {
	return options.find(option => sameShellPath(option.path, shellPath))?.label ?? shellBaseName(shellPath);
}

function mergeShellOptions(
	detected: readonly TerminalShellOption[],
	defaultShell: string | null,
	customShells: readonly string[],
): TerminalShellOption[] {
	const merged: TerminalShellOption[] = [...detected];
	const appendCustom = (candidate: string | null | undefined) => {
		const trimmed = candidate?.trim();
		if (!trimmed) return;
		if (merged.some(option => sameShellPath(option.path, trimmed))) return;
		merged.push({ path: trimmed, label: shellBaseName(trimmed), kind: "custom" });
	};
	appendCustom(defaultShell);
	for (const custom of customShells) appendCustom(custom);
	return merged;
}

function TerminalShellMenu({
	anchor,
	triggerRef,
	shells,
	defaultShell,
	onOpenWithShell,
	onSetDefault,
	onResetDefault,
	onBrowseCustom,
	onClose,
}: {
	anchor: { x: number; y: number };
	triggerRef: React.RefObject<HTMLElement | null>;
	shells: readonly TerminalShellOption[];
	defaultShell: string | null;
	onOpenWithShell: (shellPath: string) => void;
	onSetDefault: (shellPath: string, label: string) => void;
	onResetDefault: () => void;
	onBrowseCustom: () => void;
	onClose: () => void;
}) {
	const t = useT();
	const menuRef = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState({ left: anchor.x, top: anchor.y });

	useLayoutEffect(() => {
		void shells.length;
		void defaultShell;
		const el = menuRef.current;
		if (!el) return;
		const width = Number.isFinite(el.offsetWidth) ? el.offsetWidth : 260;
		const height = Number.isFinite(el.offsetHeight) ? el.offsetHeight : 220;
		const winW =
			Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : anchor.x + width + 8;
		const winH =
			Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : anchor.y + height + 8;
		setPos({
			left: Math.max(8, Math.min(anchor.x, winW - width - 8)),
			top: Math.max(8, Math.min(anchor.y, winH - height - 8)),
		});
	}, [anchor.x, anchor.y, shells.length, defaultShell]);

	useEffect(() => {
		const onDown = (event: PointerEvent) => {
			const target = event.target as globalThis.Node | null;
			if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) {
				onClose();
			}
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event)) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				onClose();
			}
		};
		window.addEventListener("pointerdown", onDown, true);
		window.addEventListener("keydown", onKey, true);
		return () => {
			window.removeEventListener("pointerdown", onDown, true);
			window.removeEventListener("keydown", onKey, true);
		};
	}, [onClose, triggerRef]);

	return createPortal(
		<div
			ref={menuRef}
			role="menu"
			aria-label={t("terminal.shellMenu")}
			data-terminal-shell-menu=""
			data-yields-to-dialog=""
			style={{ left: pos.left, top: pos.top }}
			className="fixed z-[100] flex w-72 max-w-[calc(100vw-16px)] flex-col rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated) p-1.5 shadow-(--omp-shadow-md)"
		>
			<div className="px-2 py-1 text-omp-xxs font-medium text-(--omp-dim)">{t("terminal.shellMenuHeading")}</div>
			<div className="max-h-60 overflow-y-auto">
				{shells.length === 0 ? (
					<div className="px-2 py-2 text-omp-xs text-(--omp-dim)">{t("terminal.shellEmpty")}</div>
				) : (
					shells.map(option => {
						const isDefault = sameShellPath(defaultShell, option.path);
						return (
							<div
								key={option.path}
								className="group flex items-center gap-1 rounded-md hover:bg-(--omp-selected-bg)"
							>
								<button
									type="button"
									role="menuitem"
									data-terminal-shell-option={option.path}
									onClick={() => onOpenWithShell(option.path)}
									title={option.path}
									className="flex min-w-0 flex-1 flex-col items-start px-2 py-1.5 text-left"
								>
									<span className="flex w-full items-center gap-1.5 text-omp-xs font-medium text-(--omp-text)">
										<SquareTerminal aria-hidden="true" size={12} className="shrink-0 text-(--omp-muted)" />
										<span className="truncate">{option.label}</span>
										{isDefault && (
											<span className="shrink-0 rounded bg-(--omp-accent-dim) px-1 py-0.5 text-omp-xxs font-medium text-(--omp-accent)">
												{t("terminal.shellDefaultBadge")}
											</span>
										)}
									</span>
									<span className="w-full truncate pl-[18px] font-mono text-omp-xxs text-(--omp-dim)">
										{option.path}
									</span>
								</button>
								<button
									type="button"
									data-terminal-shell-set-default={option.path}
									aria-label={t("terminal.shellSetDefault")}
									title={t("terminal.shellSetDefault")}
									onClick={event => {
										event.stopPropagation();
										onSetDefault(option.path, option.label);
									}}
									className={cx(
										"omp-pressable mr-1 flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-(--omp-bg-tertiary)",
										isDefault
											? "text-(--omp-accent)"
											: "text-(--omp-dim) opacity-70 hover:text-(--omp-text) hover:opacity-100",
									)}
								>
									{isDefault ? <Check size={12} /> : <Pin size={12} />}
								</button>
							</div>
						);
					})
				)}
			</div>
			<div className="my-1 h-px bg-(--omp-border-muted)" />
			<button
				type="button"
				role="menuitem"
				data-terminal-shell-browse=""
				onClick={onBrowseCustom}
				className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-omp-xs text-(--omp-text) hover:bg-(--omp-selected-bg)"
			>
				<FolderOpen aria-hidden="true" size={13} className="shrink-0 text-(--omp-muted)" />
				<span className="truncate">{t("terminal.shellBrowse")}</span>
			</button>
			{defaultShell !== null && (
				<button
					type="button"
					role="menuitem"
					data-terminal-shell-reset-default=""
					onClick={onResetDefault}
					className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-omp-xs text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
				>
					<RotateCcw aria-hidden="true" size={13} className="shrink-0" />
					<span className="truncate">{t("terminal.shellResetDefault")}</span>
				</button>
			)}
		</div>,
		document.body,
	);
}

function TerminalChip({
	terminal,
	active,
	onSelect,
	onClose,
	onContextMenu,
}: {
	terminal: RpcTerminalInfo;
	active: boolean;
	onSelect: () => void;
	onClose: () => void;
	onContextMenu: (event: ReactMouseEvent<HTMLDivElement>) => void;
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
			data-terminal-chip={terminal.terminalId}
			data-terminal-kind={terminal.kind}
			onContextMenu={onContextMenu}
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
	const defaultShell = useTerminalsStore(state => state.defaultShell);
	const [detectedShells, setDetectedShells] = useState<TerminalShellOption[]>([]);
	const [customShells, setCustomShells] = useState<string[]>([]);
	const [shellMenu, setShellMenu] = useState<{ x: number; y: number } | null>(null);
	const [chipMenu, setChipMenu] = useState<{ terminal: RpcTerminalInfo; x: number; y: number } | null>(null);
	const [pendingSwitch, setPendingSwitch] = useState<{
		tabId: string;
		terminalId: string;
		shellPath: string;
		label: string;
	} | null>(null);
	const shellTriggerRef = useRef<HTMLDivElement>(null);

	const shellOptions = useMemo(
		() => mergeShellOptions(detectedShells, defaultShell, customShells),
		[detectedShells, defaultShell, customShells],
	);

	const loadDetectedShells = useCallback(async (): Promise<TerminalShellOption[]> => {
		const listFn = window.omp?.system?.listTerminalShells;
		if (typeof listFn !== "function") return [];
		try {
			const list = await listFn();
			if (Array.isArray(list)) {
				setDetectedShells(list);
				return list;
			}
		} catch {
			// Best effort: fall back to empty list / custom browse.
		}
		return [];
	}, []);

	// Clear stale errors, transient menus, and pending switch modals when switching tabs (UX-B09).
	// biome-ignore lint/correctness/useExhaustiveDependencies: state belongs to the tab that opened it.
	useEffect(() => {
		setError(null);
		setChipMenu(null);
		setShellMenu(null);
		setPendingSwitch(null);
	}, [tabId]);

	const startShell = useCallback(
		async (explicitShell?: string): Promise<void> => {
			if (!tabId || openingTabsRef.current.has(tabId)) return;
			const originTabId = tabId;
			openingTabsRef.current.add(originTabId);
			setOpeningTabs(new Set(openingTabsRef.current));
			setError(null);
			let savedDefault: string | null = null;
			try {
				savedDefault = explicitShell === undefined ? await ensureDefaultTerminalShellLoaded() : null;
				const requestedShell = explicitShell ?? savedDefault ?? undefined;
				const openedId = await openTerminal(originTabId, requestedShell ? { shell: requestedShell } : undefined);
				if (openedId && requestedShell) {
					shellPathsByTerminal.set(terminalShellKey(originTabId, openedId), requestedShell);
				}
			} catch (err) {
				// If a previously saved default shell was uninstalled, fall back cleanly to the system shell.
				if (explicitShell === undefined && savedDefault && /not found|not executable/i.test(describeError(err))) {
					toast({
						variant: "warning",
						message: t("terminal.shellDefaultFallback", { shell: shellBaseName(savedDefault) }),
					});
					try {
						await openTerminal(originTabId);
						return;
					} catch (fallbackErr) {
						if (activeTabIdRef.current === originTabId) setError(describeError(fallbackErr));
						return;
					}
				}
				if (activeTabIdRef.current === originTabId) setError(describeError(err));
			} finally {
				openingTabsRef.current.delete(originTabId);
				setOpeningTabs(new Set(openingTabsRef.current));
			}
		},
		[t, tabId],
	);

	const pickCustomShellExecutable = useCallback(async (): Promise<string | null> => {
		const showOpenDialog = window.omp?.system?.showOpenDialog;
		if (typeof showOpenDialog !== "function") return null;
		const winHost =
			detectedShells.some(item => isWindowsPath(item.path)) ||
			/Win/i.test(typeof navigator !== "undefined" ? navigator.platform : "");
		const filters = winHost ? [{ name: "Shell Executables", extensions: ["exe", "cmd", "bat", "com"] }] : undefined;
		const picked = await showOpenDialog(filters, { single: true });
		const chosen = picked?.[0]?.trim();
		if (!chosen) return null;
		setCustomShells(prev => (prev.some(item => sameShellPath(item, chosen)) ? prev : [...prev, chosen]));
		return chosen;
	}, [detectedShells]);

	const openShellMenuAtTrigger = useCallback(
		(coords?: { x: number; y: number }) => {
			if (!sidecarUp) return;
			if (shellMenu && !coords) {
				setShellMenu(null);
				return;
			}
			const rect = shellTriggerRef.current?.getBoundingClientRect();
			setShellMenu(
				coords ?? {
					x: rect ? rect.left : 16,
					y: rect ? rect.bottom + 4 : 48,
				},
			);
			void loadDetectedShells();
		},
		[loadDetectedShells, shellMenu, sidecarUp],
	);

	const performSwitchShell = useCallback(async (targetTabId: string, terminalId: string, shellPath: string) => {
		if (openingTabsRef.current.has(targetTabId)) return;
		openingTabsRef.current.add(targetTabId);
		setOpeningTabs(new Set(openingTabsRef.current));
		setError(null);
		try {
			const replacementId = await switchTerminalShell(targetTabId, terminalId, shellPath);
			if (replacementId) {
				shellPathsByTerminal.delete(terminalShellKey(targetTabId, terminalId));
				shellPathsByTerminal.set(terminalShellKey(targetTabId, replacementId), shellPath);
			}
		} catch (err) {
			if (activeTabIdRef.current === targetTabId) setError(describeError(err));
		} finally {
			openingTabsRef.current.delete(targetTabId);
			setOpeningTabs(new Set(openingTabsRef.current));
		}
	}, []);

	const restartShell = useCallback(
		async (terminal: RpcTerminalInfo): Promise<void> => {
			if (!tabId || !sidecarUp || terminal.kind !== "shell" || openingTabsRef.current.has(tabId)) return;
			const originTabId = tabId;
			openingTabsRef.current.add(originTabId);
			setOpeningTabs(new Set(openingTabsRef.current));
			setError(null);
			const oldKey = terminalShellKey(originTabId, terminal.terminalId);
			const recordedShell = shellPathsByTerminal.get(oldKey);
			const titleMatchedShell =
				recordedShell ??
				shellOptions.find(
					option =>
						sameShellPath(option.path, terminal.title) ||
						shellBaseName(option.path).toLowerCase() === terminal.title.toLowerCase(),
				)?.path;
			let savedDefault: string | null = null;
			try {
				savedDefault = titleMatchedShell === undefined ? await ensureDefaultTerminalShellLoaded() : null;
				const requestedShell = titleMatchedShell ?? savedDefault ?? undefined;
				let replacementId: string | null = null;
				let effectiveShell = requestedShell;
				try {
					replacementId = await openTerminal(originTabId, {
						cols: terminal.cols,
						rows: terminal.rows,
						cwd: terminal.cwd,
						...(requestedShell ? { shell: requestedShell } : {}),
					});
				} catch (err) {
					if (
						titleMatchedShell === undefined &&
						savedDefault &&
						/not found|not executable/i.test(describeError(err))
					) {
						toast({
							variant: "warning",
							message: t("terminal.shellDefaultFallback", { shell: shellBaseName(savedDefault) }),
						});
						effectiveShell = undefined;
						replacementId = await openTerminal(originTabId, {
							cols: terminal.cols,
							rows: terminal.rows,
							cwd: terminal.cwd,
						});
					} else {
						throw err;
					}
				}
				if (replacementId) {
					shellPathsByTerminal.delete(oldKey);
					if (effectiveShell) {
						shellPathsByTerminal.set(terminalShellKey(originTabId, replacementId), effectiveShell);
					}
					await closeTerminal(originTabId, terminal.terminalId);
				}
			} catch (err) {
				if (activeTabIdRef.current === originTabId) setError(describeError(err));
			} finally {
				openingTabsRef.current.delete(originTabId);
				setOpeningTabs(new Set(openingTabsRef.current));
			}
		},
		[shellOptions, sidecarUp, t, tabId],
	);

	const requestSwitchShell = useCallback(
		(terminal: RpcTerminalInfo, shellPath: string, label: string) => {
			if (!tabId || terminal.kind !== "shell") return;
			if (terminal.running) {
				setPendingSwitch({ tabId, terminalId: terminal.terminalId, shellPath, label });
				return;
			}
			void performSwitchShell(tabId, terminal.terminalId, shellPath);
		},
		[performSwitchShell, tabId],
	);

	const chipMenuItems = useMemo((): ContextMenuItem[] => {
		if (!chipMenu || !tabId) return [];
		const { terminal } = chipMenu;
		const items: ContextMenuItem[] = [];
		if (terminal.kind === "shell") {
			for (const option of shellOptions) {
				items.push({
					id: `switch:${option.path}`,
					label: t("terminal.switchShell", { shell: option.label }),
					description: option.path,
					icon: SquareTerminal,
					disabled: !sidecarUp || opening,
					onSelect: () => {
						setChipMenu(null);
						requestSwitchShell(terminal, option.path, option.label);
					},
				});
			}
			items.push({
				id: "switch:browse",
				label: t("terminal.switchShellBrowse"),
				icon: FolderOpen,
				dividerBefore: items.length > 0,
				disabled: !sidecarUp || opening,
				onSelect: () => {
					setChipMenu(null);
					void pickCustomShellExecutable().then(chosen => {
						if (!chosen) return;
						requestSwitchShell(terminal, chosen, shellDisplayName(chosen, shellOptions));
					});
				},
			});
		}
		items.push({
			id: "close",
			label: t("terminal.close"),
			icon: X,
			dividerBefore: items.length > 0,
			onSelect: () => {
				setChipMenu(null);
				shellPathsByTerminal.delete(terminalShellKey(tabId, terminal.terminalId));
				void closeTerminal(tabId, terminal.terminalId);
			},
		});
		return items;
	}, [chipMenu, opening, pickCustomShellExecutable, requestSwitchShell, shellOptions, sidecarUp, t, tabId]);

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
							onClose={() => {
								shellPathsByTerminal.delete(terminalShellKey(tabId, terminal.terminalId));
								void closeTerminal(tabId, terminal.terminalId);
							}}
							onContextMenu={event => {
								event.preventDefault();
								setShellMenu(null);
								setChipMenu({ terminal, x: event.clientX, y: event.clientY });
								if (terminal.kind === "shell") void loadDetectedShells();
							}}
						/>
					))}
				<div
					ref={shellTriggerRef}
					className="ml-0.5 inline-flex shrink-0 items-center rounded-md border border-transparent hover:border-(--omp-border-muted)"
				>
					<button
						type="button"
						data-terminal-new=""
						aria-label={t("terminal.new")}
						title={
							defaultShell
								? `${t("terminal.new")} (${shellDisplayName(defaultShell, shellOptions)})`
								: t("terminal.new")
						}
						disabled={!sidecarUp || opening}
						onClick={() => void startShell()}
						onContextMenu={event => {
							event.preventDefault();
							openShellMenuAtTrigger({ x: event.clientX, y: event.clientY });
						}}
						className="omp-pressable flex size-7 shrink-0 items-center justify-center rounded-l-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-40"
					>
						<Plus size={15} />
					</button>
					<button
						type="button"
						data-terminal-shell-menu-trigger=""
						aria-label={t("terminal.shellMenu")}
						title={t("terminal.shellMenu")}
						aria-haspopup="menu"
						aria-expanded={shellMenu !== null}
						disabled={!sidecarUp || opening}
						onClick={() => openShellMenuAtTrigger()}
						className="omp-pressable flex h-7 w-5 shrink-0 items-center justify-center rounded-r-md text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:pointer-events-none disabled:opacity-40"
					>
						<ChevronDown size={12} />
					</button>
				</div>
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
			{active && !active.running && (
				<div
					role="status"
					data-terminal-exited-bar=""
					className="flex shrink-0 items-center justify-between gap-2 border-b border-(--omp-border-muted) bg-(--omp-warning-dim) px-3 py-1.5 text-omp-xs text-(--omp-text)"
				>
					<span className="min-w-0 truncate">
						{t("terminal.exitedNotice")}
						{active.exitCode !== undefined && (
							<span className="ml-1 font-mono text-(--omp-muted)">({active.exitCode})</span>
						)}
					</span>
					<div className="flex shrink-0 items-center gap-1.5">
						{active.kind === "shell" && (
							<Button
								size="sm"
								variant="secondary"
								data-terminal-restart=""
								disabled={!sidecarUp || opening}
								icon={<RotateCcw size={12} />}
								onClick={() => void restartShell(active)}
							>
								{t("terminal.restartShell")}
							</Button>
						)}
						<Button
							size="sm"
							variant="ghost"
							data-terminal-exited-close=""
							onClick={() => {
								if (!tabId) return;
								shellPathsByTerminal.delete(terminalShellKey(tabId, active.terminalId));
								void closeTerminal(tabId, active.terminalId);
							}}
						>
							{t("terminal.closeTab")}
						</Button>
					</div>
				</div>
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
			{shellMenu && (
				<TerminalShellMenu
					anchor={shellMenu}
					triggerRef={shellTriggerRef}
					shells={shellOptions}
					defaultShell={defaultShell}
					onOpenWithShell={shellPath => {
						setShellMenu(null);
						void startShell(shellPath);
					}}
					onSetDefault={(shellPath, label) => {
						setDefaultTerminalShell(shellPath);
						setShellMenu(null);
						toast({ variant: "success", message: t("terminal.shellDefaultSaved", { shell: label }) });
					}}
					onResetDefault={() => {
						setDefaultTerminalShell(null);
						setShellMenu(null);
						toast({ variant: "info", message: t("terminal.shellDefaultCleared") });
					}}
					onBrowseCustom={() => {
						setShellMenu(null);
						void pickCustomShellExecutable().then(chosen => {
							if (chosen) void startShell(chosen);
						});
					}}
					onClose={() => setShellMenu(null)}
				/>
			)}
			{chipMenu && chipMenuItems.length > 0 && (
				<ContextMenu
					items={chipMenuItems}
					x={chipMenu.x}
					y={chipMenu.y}
					label={chipMenu.terminal.title}
					onClose={() => setChipMenu(null)}
				/>
			)}
			<Modal
				open={pendingSwitch !== null}
				size="sm"
				title={t("terminal.switchConfirmTitle")}
				onClose={() => setPendingSwitch(null)}
			>
				{pendingSwitch && (
					<div className="space-y-4">
						<p className="text-omp-xs leading-relaxed text-(--omp-text-secondary)">
							{t("terminal.switchConfirmBody", { shell: pendingSwitch.label })}
						</p>
						<div className="flex items-center justify-end gap-2">
							<Button size="sm" variant="ghost" onClick={() => setPendingSwitch(null)}>
								{t("common.cancel")}
							</Button>
							<Button
								size="sm"
								variant="primary"
								data-terminal-switch-confirm=""
								onClick={() => {
									const target = pendingSwitch;
									setPendingSwitch(null);
									if (target.tabId !== activeTabIdRef.current) return;
									void performSwitchShell(target.tabId, target.terminalId, target.shellPath);
								}}
							>
								{t("terminal.switchConfirmAction")}
							</Button>
						</div>
					</div>
				)}
			</Modal>
		</div>
	);
}
