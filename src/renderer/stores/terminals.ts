/**
 * Sidecar-hosted terminals, per tab: the list the Terminal panel shows and one
 * xterm per terminal. The xterms outlive the panel — closing the drawer or
 * switching tabs keeps the scrollback and the running program — so they live
 * here, not in a component.
 *
 * Output arrives as TERMINAL_FRAME pushes for every tab, visible or not. A
 * window that missed a terminal's opening (it reloaded) adopts it from the
 * sidecar's snapshot instead, and `seq` keeps the snapshot and the live frames
 * from printing anything twice.
 */
import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import type { ITheme, Terminal } from "@xterm/xterm";
import { create } from "zustand";
import type {
	RpcCommand,
	RpcResponse,
	RpcTerminalFrame,
	RpcTerminalInfo,
	RpcTerminalOutputFrame,
	RpcTerminalSnapshot,
} from "../../shared/rpc-types";
import { translate } from "../lib/i18n";
import { registerTerminalLinks, terminalLinkHandler } from "../lib/terminal-links";
import { unseenOutput } from "../lib/terminal-output";
import { isTabClosed, isTabClosing } from "./tabs";

interface XtermRuntime {
	Terminal: typeof Terminal;
	FitAddon: typeof FitAddon;
	SearchAddon: typeof SearchAddon;
}

let xtermRuntime: XtermRuntime | null = null;
let xtermPromise: Promise<XtermRuntime> | null = null;
let configuredFontFamily: string | null = null;

function loadXterm(): Promise<XtermRuntime> {
	if (xtermRuntime) return Promise.resolve(xtermRuntime);
	if (!xtermPromise) {
		xtermPromise = Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit"), import("@xterm/addon-search")])
			.then(([xtermMod, fitMod, searchMod]) => {
				xtermRuntime = {
					Terminal: xtermMod.Terminal,
					FitAddon: fitMod.FitAddon,
					SearchAddon: searchMod.SearchAddon,
				};
				return xtermRuntime;
			})
			.catch(err => {
				xtermPromise = null;
				throw err;
			});
	}
	return xtermPromise;
}

export interface TabTerminals {
	terminals: RpcTerminalInfo[];
	activeId: string | null;
}

export const TERMINAL_DEFAULT_SHELL_PREF = "terminalDefaultShell";

interface TerminalsStore {
	byTab: Record<string, TabTerminals>;
	/** The last terminal that asked to be shown: an agent command waiting on the user. */
	reveal: { tabId: string; terminalId: string; nonce: number } | null;
	/** Shared font size across all mounted terminal panels. */
	fontSize: number;
	/** GUI-only default shell path for sidebar terminals (null = system/Core default). Never writes Core `shellPath`. */
	defaultShell: string | null;
	/** True once `defaultShell` has been hydrated from prefs or explicitly set by the user. */
	defaultShellHydrated: boolean;
	/** Bumped once a lazy xterm view instance finishes initializing. */
	viewVersion: number;
}

export const useTerminalsStore = create<TerminalsStore>()(() => ({
	byTab: {},
	reveal: null,
	fontSize: 12,
	defaultShell: null,
	defaultShellHydrated: false,
	viewVersion: 0,
}));

let defaultShellLoadPromise: Promise<string | null> | null = null;

/** Set or clear the GUI-local default sidebar terminal shell without touching Core `shellPath`. */
export function setDefaultTerminalShell(shell: string | null, persist = true): void {
	const normalized = typeof shell === "string" && shell.trim() ? shell.trim() : null;
	useTerminalsStore.setState({ defaultShell: normalized, defaultShellHydrated: true });
	if (persist && typeof window !== "undefined" && typeof window.omp?.prefs?.set === "function") {
		void window.omp.prefs.set(TERMINAL_DEFAULT_SHELL_PREF, normalized).catch(() => {});
	}
}

/**
 * Resolve the persisted GUI-local default terminal shell once before auto-opening
 * the first terminal, avoiding a startup race against `App.tsx`'s async `prefs.get()`.
 */
export async function ensureDefaultTerminalShellLoaded(): Promise<string | null> {
	const state = useTerminalsStore.getState();
	if (state.defaultShellHydrated) return state.defaultShell;
	if (!defaultShellLoadPromise) {
		const getPref = typeof window !== "undefined" ? window.omp?.prefs?.get : undefined;
		if (typeof getPref !== "function") {
			useTerminalsStore.setState({ defaultShellHydrated: true });
			return useTerminalsStore.getState().defaultShell;
		}
		defaultShellLoadPromise = Promise.resolve(getPref(TERMINAL_DEFAULT_SHELL_PREF))
			.then(raw => {
				// Never overwrite a value the user already set while this read was in flight.
				if (useTerminalsStore.getState().defaultShellHydrated) {
					return useTerminalsStore.getState().defaultShell;
				}
				const normalized = typeof raw === "string" && raw.trim() ? raw.trim() : null;
				useTerminalsStore.setState({ defaultShell: normalized, defaultShellHydrated: true });
				return normalized;
			})
			.catch(() => {
				if (!useTerminalsStore.getState().defaultShellHydrated) {
					useTerminalsStore.setState({ defaultShellHydrated: true });
				}
				return useTerminalsStore.getState().defaultShell;
			})
			.finally(() => {
				defaultShellLoadPromise = null;
			});
	}
	return defaultShellLoadPromise;
}

/** Test seam: clear default-shell hydration state so tests can exercise async startup reads. */
export function resetDefaultTerminalShellForTest(): void {
	defaultShellLoadPromise = null;
	useTerminalsStore.setState({ defaultShell: null, defaultShellHydrated: false });
}

const EMPTY: TabTerminals = { terminals: [], activeId: null };

export function useTabTerminals(tabId: string | null): TabTerminals {
	return useTerminalsStore(state => (tabId ? (state.byTab[tabId] ?? EMPTY) : EMPTY));
}

function updateTab(tabId: string, update: (current: TabTerminals) => TabTerminals): void {
	useTerminalsStore.setState(state => ({ byTab: { ...state.byTab, [tabId]: update(state.byTab[tabId] ?? EMPTY) } }));
}

function upsertInfo(tabId: string, info: RpcTerminalInfo, activate: boolean): void {
	updateTab(tabId, current => {
		const index = current.terminals.findIndex(terminal => terminal.terminalId === info.terminalId);
		const terminals =
			index === -1
				? [...current.terminals, info]
				: current.terminals.map((terminal, i) => (i === index ? info : terminal));
		return { terminals, activeId: activate || current.activeId === null ? info.terminalId : current.activeId };
	});
}

function removeInfo(tabId: string, terminalId: string): void {
	updateTab(tabId, current => {
		const terminals = current.terminals.filter(terminal => terminal.terminalId !== terminalId);
		const activeId = current.activeId === terminalId ? (terminals.at(-1)?.terminalId ?? null) : current.activeId;
		return { terminals, activeId };
	});
}

export function setActiveTerminal(tabId: string, terminalId: string): void {
	updateTab(tabId, current => ({ ...current, activeId: terminalId }));
}

// ── xterm views ─────────────────────────────────────────────────────────────

export interface TerminalView {
	readonly term: Terminal;
	readonly fit: FitAddon;
	readonly search: SearchAddon;
	/** xterm's element; the panel moves it in and out of the document. */
	readonly host: HTMLDivElement;
	opened: boolean;
	/** Output written so far, as the sidecar counts it. */
	shownSeq: number;
	/** Live frames held while the snapshot loads; null once it has. */
	pending: RpcTerminalOutputFrame[] | null;
	exited: boolean;
}

const views = new Map<string, TerminalView>();

function viewKey(tabId: string, terminalId: string): string {
	return `${tabId}\u0000${terminalId}`;
}

function command(tabId: string, rpcCommand: RpcCommand): Promise<RpcResponse> {
	return window.omp.rpc.commandForTab(tabId, rpcCommand);
}

/** xterm colors from the active GUI theme (custom properties resolve to plain colors). */
export function terminalTheme(): ITheme {
	const styles = getComputedStyle(document.documentElement);
	const color = (name: string, fallback: string): string => styles.getPropertyValue(name).trim() || fallback;
	return {
		background: color("--omp-code-bg", "#181818"),
		foreground: color("--omp-text", "#ececec"),
		cursor: color("--omp-accent", "#5aa9ff"),
		cursorAccent: color("--omp-code-bg", "#181818"),
		selectionBackground: color("--omp-accent-glow", "rgba(90, 169, 255, 0.25)"),
		black: color("--omp-ansi-black", "#6b6b6b"),
		red: color("--omp-ansi-red", "#f38b82"),
		green: color("--omp-ansi-green", "#6fcf97"),
		yellow: color("--omp-ansi-yellow", "#e8b75f"),
		blue: color("--omp-ansi-blue", "#79b8ff"),
		magenta: color("--omp-ansi-magenta", "#f2b880"),
		cyan: color("--omp-ansi-cyan", "#d2a8ff"),
		white: color("--omp-ansi-white", "#c5c5c5"),
		brightBlack: color("--omp-ansi-bright-black", "#8f8f8f"),
		brightRed: color("--omp-ansi-bright-red", "#f38b82"),
		brightGreen: color("--omp-ansi-bright-green", "#6fcf97"),
		brightYellow: color("--omp-ansi-bright-yellow", "#e8b75f"),
		brightBlue: color("--omp-ansi-bright-blue", "#79b8ff"),
		brightMagenta: color("--omp-ansi-bright-magenta", "#f2b880"),
		brightCyan: color("--omp-ansi-bright-cyan", "#d2a8ff"),
		brightWhite: color("--omp-ansi-bright-white", "#ececec"),
	};
}

/** Re-theme every terminal (the GUI switched between light and dark). */
export function applyTerminalTheme(): void {
	const theme = terminalTheme();
	for (const view of views.values()) view.term.options.theme = theme;
}

export function applyTerminalFontFamily(fontFamily: string): void {
	const resolved = fontFamily || "monospace";
	configuredFontFamily = resolved;
	for (const view of views.values()) view.term.options.fontFamily = resolved;
}

export function getTerminalFontSize(): number {
	return useTerminalsStore.getState().fontSize;
}

export function setTerminalFontSize(nextSize: number): number {
	const clamped = Math.max(9, Math.min(24, Math.round(nextSize)));
	useTerminalsStore.setState({ fontSize: clamped });
	for (const view of views.values()) {
		view.term.options.fontSize = clamped;
		if (!view.opened || !view.host.isConnected || view.host.clientWidth === 0 || view.host.clientHeight === 0) {
			continue;
		}
		try {
			view.fit.fit();
		} catch {
			// Hidden terminal refits on next reveal.
		}
	}
	return clamped;
}

/** Extract selected terminal text, or the last `maxLines` non-empty buffer lines when nothing is selected. */
export function readTerminalQuoteText(tabId: string, terminalId: string, maxLines = 30): string {
	const view = terminalView(tabId, terminalId);
	if (!view) return "";
	const selection = view.term.getSelection().trim();
	if (selection) return selection;
	const buffer = view.term.buffer.active;
	const lines: string[] = [];
	for (let i = buffer.length - 1; i >= 0 && lines.length < maxLines; i--) {
		const line = buffer.getLine(i)?.translateToString(true) ?? "";
		if (lines.length === 0 && !line.trim()) continue;
		lines.push(line);
	}
	return lines.reverse().join("\n").trim();
}

const pendingBootFrames = new Map<string, RpcTerminalFrame[]>();
const creatingViews = new Map<string, Promise<TerminalView | null>>();

function createViewSync(runtime: XtermRuntime, tabId: string, info: RpcTerminalInfo): TerminalView {
	const styles = getComputedStyle(document.documentElement);
	const term = new runtime.Terminal({
		cols: info.cols,
		rows: info.rows,
		fontFamily: configuredFontFamily || styles.getPropertyValue("--font-mono").trim() || "monospace",
		fontSize: useTerminalsStore.getState().fontSize,
		lineHeight: 1.15,
		cursorBlink: true,
		scrollback: 10_000,
		theme: terminalTheme(),
		linkHandler: terminalLinkHandler,
	});
	const fit = new runtime.FitAddon();
	const search = new runtime.SearchAddon();
	term.loadAddon(fit);
	term.loadAddon(search);
	registerTerminalLinks(term);
	const host = document.createElement("div");
	host.className = "omp-terminal-host";
	const view: TerminalView = {
		term,
		fit,
		search,
		host,
		opened: false,
		shownSeq: 0,
		pending: null,
		exited: !info.running,
	};
	const { terminalId } = info;
	const send = (data: string): void => {
		if (!view.exited) void command(tabId, { type: "terminal_input", terminalId, data }).catch(() => {});
	};
	term.onData(send);
	term.onBinary(send);
	term.onResize(({ cols, rows }) => {
		if (!view.exited) void command(tabId, { type: "terminal_resize", terminalId, cols, rows }).catch(() => {});
	});
	views.set(viewKey(tabId, terminalId), view);
	useTerminalsStore.setState(state => ({ viewVersion: state.viewVersion + 1 }));
	return view;
}

async function ensureView(tabId: string, info: RpcTerminalInfo, holdPending = false): Promise<TerminalView | null> {
	const key = viewKey(tabId, info.terminalId);
	const existing = views.get(key);
	if (existing) return existing;
	if (xtermRuntime) {
		const created = createViewSync(xtermRuntime, tabId, info);
		if (holdPending) created.pending = [];
		return created;
	}
	const inFlight = creatingViews.get(key);
	if (inFlight) return inFlight;
	if (!pendingBootFrames.has(key)) pendingBootFrames.set(key, []);
	const promise = loadXterm()
		.then(runtime => {
			creatingViews.delete(key);
			const queued = pendingBootFrames.get(key);
			pendingBootFrames.delete(key);
			if (!queued || isTabClosed(tabId) || isTabClosing(tabId)) return null;
			const created = views.get(key) ?? createViewSync(runtime, tabId, info);
			if (holdPending) created.pending = [];
			for (const frame of queued) {
				if (frame.type === "terminal_output") {
					if (created.pending) created.pending.push(frame);
					else writeOutput(created, frame);
				} else if (frame.type === "terminal_exit") {
					markExited(tabId, frame.terminalId, frame.exitCode);
				} else if (frame.type === "terminal_closed") {
					disposeView(tabId, frame.terminalId);
					removeInfo(tabId, frame.terminalId);
					return null;
				}
			}
			return created;
		})
		.catch(() => {
			creatingViews.delete(key);
			pendingBootFrames.delete(key);
			return null;
		});
	creatingViews.set(key, promise);
	return promise;
}

export function terminalView(tabId: string, terminalId: string): TerminalView | undefined {
	return views.get(viewKey(tabId, terminalId));
}

function disposeView(tabId: string, terminalId: string): void {
	const key = viewKey(tabId, terminalId);
	pendingBootFrames.delete(key);
	creatingViews.delete(key);
	const view = views.get(key);
	if (!view) return;
	views.delete(key);
	view.host.remove();
	view.term.dispose();
}

function writeOutput(view: TerminalView, frame: RpcTerminalOutputFrame): void {
	const text = unseenOutput(view.shownSeq, frame);
	view.shownSeq = Math.max(view.shownSeq, frame.seq);
	if (text) view.term.write(text);
}

function markExited(tabId: string, terminalId: string, exitCode: number | undefined): void {
	const view = views.get(viewKey(tabId, terminalId));
	if (view && !view.exited) {
		view.exited = true;
		const notice =
			exitCode === undefined
				? translate("terminal.exited")
				: translate("terminal.exitedWithCode", { code: exitCode });
		view.term.write(`\r\n\x1b[2m${notice}\x1b[0m\r\n`);
	}
	const info = useTerminalsStore.getState().byTab[tabId]?.terminals.find(t => t.terminalId === terminalId);
	if (info) upsertInfo(tabId, { ...info, running: false, ...(exitCode === undefined ? {} : { exitCode }) }, false);
}

// ── frames and commands ─────────────────────────────────────────────────────

export function handleTerminalFrame(tabId: string, frame: RpcTerminalFrame): void {
	if (isTabClosed(tabId) || isTabClosing(tabId)) return;
	switch (frame.type) {
		case "terminal_opened": {
			const { terminal } = frame;
			const key = viewKey(tabId, terminal.terminalId);
			if (!views.has(key) && !creatingViews.has(key)) void ensureView(tabId, terminal);
			upsertInfo(tabId, terminal, frame.reveal === true);
			if (frame.reveal) {
				useTerminalsStore.setState({ reveal: { tabId, terminalId: terminal.terminalId, nonce: Date.now() } });
			}
			return;
		}
		case "terminal_output": {
			const key = viewKey(tabId, frame.terminalId);
			const bootQueue = pendingBootFrames.get(key);
			if (bootQueue) {
				bootQueue.push(frame);
				return;
			}
			const view = views.get(key);
			// A terminal this window never saw open: its snapshot includes this frame.
			if (!view) void syncTerminals(tabId);
			else if (view.pending) view.pending.push(frame);
			else writeOutput(view, frame);
			return;
		}
		case "terminal_exit": {
			const key = viewKey(tabId, frame.terminalId);
			const bootQueue = pendingBootFrames.get(key);
			if (bootQueue) {
				bootQueue.push(frame);
				const info = useTerminalsStore
					.getState()
					.byTab[tabId]?.terminals.find(t => t.terminalId === frame.terminalId);
				if (info)
					upsertInfo(
						tabId,
						{ ...info, running: false, ...(frame.exitCode === undefined ? {} : { exitCode: frame.exitCode }) },
						false,
					);
				return;
			}
			markExited(tabId, frame.terminalId, frame.exitCode);
			return;
		}
		case "terminal_closed":
			disposeView(tabId, frame.terminalId);
			removeInfo(tabId, frame.terminalId);
			return;
	}
}

async function adoptTerminal(tabId: string, info: RpcTerminalInfo): Promise<void> {
	if (isTabClosed(tabId) || isTabClosing(tabId)) return;
	const view = await ensureView(tabId, info, true);
	if (!view) return;
	try {
		const response = await command(tabId, { type: "terminal_snapshot", terminalId: info.terminalId });
		if (isTabClosed(tabId) || isTabClosing(tabId)) {
			disposeView(tabId, info.terminalId);
			return;
		}
		if (response.success && views.get(viewKey(tabId, info.terminalId)) === view) {
			const snapshot = response.data as RpcTerminalSnapshot;
			view.term.write(snapshot.data);
			view.shownSeq = snapshot.seq;
		}
	} catch {
		if (isTabClosed(tabId) || isTabClosing(tabId)) {
			disposeView(tabId, info.terminalId);
			return;
		}
		// Without a snapshot the view starts from the next live frame.
	}
	const pending = view.pending ?? [];
	view.pending = null;
	if (isTabClosed(tabId) || isTabClosing(tabId) || views.get(viewKey(tabId, info.terminalId)) !== view) return;
	for (const frame of pending) writeOutput(view, frame);
}

const syncing = new Map<string, Promise<void>>();

/**
 * Reconcile a tab's terminals with its sidecar: adopt the ones this window has
 * not seen and drop the ones that are gone (a restarted sidecar has none).
 */
export function syncTerminals(tabId: string): Promise<void> {
	if (isTabClosed(tabId) || isTabClosing(tabId)) return Promise.resolve();
	const inFlight = syncing.get(tabId);
	if (inFlight) return inFlight;
	const run = (async () => {
		let terminals: RpcTerminalInfo[];
		try {
			const response = await command(tabId, { type: "terminal_list" });
			if (!response.success || isTabClosed(tabId) || isTabClosing(tabId)) return;
			terminals = (response.data as { terminals?: RpcTerminalInfo[] } | undefined)?.terminals ?? [];
		} catch {
			return;
		}
		const live = new Set(terminals.map(terminal => terminal.terminalId));
		for (const terminal of useTerminalsStore.getState().byTab[tabId]?.terminals ?? []) {
			if (live.has(terminal.terminalId)) continue;
			disposeView(tabId, terminal.terminalId);
			removeInfo(tabId, terminal.terminalId);
		}
		for (const terminal of terminals) {
			const key = viewKey(tabId, terminal.terminalId);
			if (!views.has(key) && !creatingViews.has(key)) void adoptTerminal(tabId, terminal);
			upsertInfo(tabId, terminal, false);
		}
	})().finally(() => syncing.delete(tabId));
	syncing.set(tabId, run);
	return run;
}

export interface OpenTerminalOptions {
	cols?: number;
	rows?: number;
	cwd?: string;
	shell?: string | null;
}

/** Start a login shell in the tab's workspace and show it. */
export async function openTerminal(tabId: string, options?: OpenTerminalOptions): Promise<string | null> {
	if (isTabClosed(tabId) || isTabClosing(tabId)) return null;
	const shell = typeof options?.shell === "string" && options.shell.trim() ? options.shell.trim() : undefined;
	const payload: { type: "terminal_open"; cols?: number; rows?: number; cwd?: string; shell?: string } = {
		type: "terminal_open",
		...(options?.cols !== undefined ? { cols: options.cols } : {}),
		...(options?.rows !== undefined ? { rows: options.rows } : {}),
		...(options?.cwd ? { cwd: options.cwd } : {}),
		...(shell ? { shell } : {}),
	};
	const response = await command(tabId, payload);
	if (!response.success) throw new Error(response.error);
	const info = response.data as RpcTerminalInfo;
	if (isTabClosed(tabId) || isTabClosing(tabId)) {
		void command(tabId, { type: "terminal_close", terminalId: info.terminalId }).catch(() => {});
		return null;
	}
	const key = viewKey(tabId, info.terminalId);
	const view = views.get(key) ?? (await ensureView(tabId, info));
	if (isTabClosed(tabId) || isTabClosing(tabId)) {
		disposeView(tabId, info.terminalId);
		void command(tabId, { type: "terminal_close", terminalId: info.terminalId }).catch(() => {});
		return null;
	}
	if (!view || !views.has(key)) return null;
	const latestInfo = useTerminalsStore.getState().byTab[tabId]?.terminals.find(t => t.terminalId === info.terminalId);
	upsertInfo(tabId, latestInfo ?? (view.exited ? { ...info, running: false } : info), true);
	return info.terminalId;
}

/**
 * Reopen a user-owned (`kind === "shell"`) terminal tab in its existing `cwd`
 * with a different shell executable, closing the replaced tab only after the
 * replacement opens cleanly. Refuses agent-owned terminals (`command`,
 * `background`, `session`) so active agent processes are never killed.
 */
export async function switchTerminalShell(tabId: string, terminalId: string, shell: string): Promise<string | null> {
	if (isTabClosed(tabId) || isTabClosing(tabId)) return null;
	const target = useTerminalsStore
		.getState()
		.byTab[tabId]?.terminals.find(candidate => candidate.terminalId === terminalId);
	if (target?.kind !== "shell") return null;
	const replacementId = await openTerminal(tabId, {
		cols: target.cols,
		rows: target.rows,
		cwd: target.cwd,
		shell,
	});
	if (!replacementId) return null;
	await closeTerminal(tabId, terminalId);
	return replacementId;
}

/** Close a terminal (kills a running program); its `terminal_closed` frame removes it. */
export async function closeTerminal(tabId: string, terminalId: string): Promise<void> {
	const response = await command(tabId, { type: "terminal_close", terminalId }).catch(() => null);
	// Already gone on the sidecar's side: drop the stale entry here.
	if (!response?.success) {
		disposeView(tabId, terminalId);
		removeInfo(tabId, terminalId);
	}
}

/** The tab closed: its sidecar and terminals are gone. */
export function forgetTabTerminals(tabId: string): void {
	const prefix = `${tabId}\u0000`;
	for (const key of new Set([...views.keys(), ...creatingViews.keys(), ...pendingBootFrames.keys()])) {
		if (!key.startsWith(prefix)) continue;
		disposeView(tabId, key.slice(prefix.length));
	}
	useTerminalsStore.setState(state => {
		const { [tabId]: _removed, ...byTab } = state.byTab;
		return {
			byTab,
			...(state.reveal?.tabId === tabId ? { reveal: null } : {}),
		};
	});
}
