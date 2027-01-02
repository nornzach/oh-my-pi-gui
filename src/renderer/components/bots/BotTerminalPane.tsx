import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import type { Terminal as XTerm } from "@xterm/xterm";
import { ChevronDown, ChevronUp, Eraser, RotateCw, Search, Terminal as TerminalIcon, X } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import type { BotTerminalEvent } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { registerTerminalLinks, terminalLinkHandler } from "../../lib/terminal-links";
import { useBotHostStore } from "../../stores/bot-host";
import { terminalTheme, useTerminalsStore } from "../../stores/terminals";
import { Button, Input } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";
import { useBotWorkspaceActive } from "./bot-workspace-context";

interface BotXtermRuntime {
	Terminal: typeof XTerm;
	FitAddon: typeof FitAddon;
	SearchAddon: typeof SearchAddon;
}

let cachedXtermRuntime: BotXtermRuntime | null = null;
let xtermLoadPromise: Promise<BotXtermRuntime> | null = null;

/** Lazy-load browser-only xterm UMD bundles (matches stores/terminals.ts so headless linkedom tests never fail). */
function loadBotXterm(): Promise<BotXtermRuntime> {
	if (cachedXtermRuntime) return Promise.resolve(cachedXtermRuntime);
	if (!xtermLoadPromise) {
		xtermLoadPromise = Promise.all([
			import("@xterm/xterm"),
			import("@xterm/addon-fit"),
			import("@xterm/addon-search"),
		])
			.then(([xtermMod, fitMod, searchMod]) => {
				cachedXtermRuntime = {
					Terminal: xtermMod.Terminal,
					FitAddon: fitMod.FitAddon,
					SearchAddon: searchMod.SearchAddon,
				};
				return cachedXtermRuntime;
			})
			.catch(err => {
				xtermLoadPromise = null;
				throw err;
			});
	}
	return xtermLoadPromise;
}

export interface BotTerminalPaneProps {
	botId: string;
	disabled?: boolean;
}

const HIGH_WATERMARK_BYTES = 128 * 1024;
const LOW_WATERMARK_BYTES = 32 * 1024;
const MAX_FALLBACK_OUTPUT_CHARS = 128 * 1024;

type TerminalStatus = "connecting" | "connected" | "exited" | "disconnected";

export const BotTerminalPane = memo(function BotTerminalPane({ botId, disabled = false }: BotTerminalPaneProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionBaseUrl = useBotHostStore(s => s.connection?.baseUrl ?? "");
	const openTerminal = useBotHostStore(s => s.openTerminal);
	const writeTerminal = useBotHostStore(s => s.writeTerminal);
	const resizeTerminal = useBotHostStore(s => s.resizeTerminal);
	const closeTerminal = useBotHostStore(s => s.closeTerminal);
	const onTerminalEvent = useBotHostStore(s => s.onTerminalEvent);
	const createTerminalWsUrl = useBotHostStore(s => s.createTerminalWsUrl);

	const [status, setStatus] = useState<TerminalStatus>("connecting");
	const [exitCode, setExitCode] = useState<number | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [connectNonce, setConnectNonce] = useState(0);
	const [searchOpen, setSearchOpen] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const [fallbackMode, setFallbackMode] = useState(false);
	const [fallbackOutput, setFallbackOutput] = useState("");

	const containerRef = useRef<HTMLDivElement>(null);
	const termRef = useRef<XTerm | null>(null);
	const fitRef = useRef<FitAddon | null>(null);
	const searchRef = useRef<SearchAddon | null>(null);
	const localSessionIdRef = useRef<string | null>(null);
	const wsRef = useRef<WebSocket | null>(null);
	const pendingChunksRef = useRef<string[]>([]);
	const xtermPendingRef = useRef(false);
	const unrenderedBytesRef = useRef(0);
	const backpressurePausedRef = useRef(false);
	const resizeTimerRef = useRef<number | null>(null);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const sendWsJson = useCallback((payload: Record<string, unknown>) => {
		const ws = wsRef.current;
		if (ws && ws.readyState === WebSocket.OPEN) {
			try {
				ws.send(JSON.stringify(payload));
			} catch {
				// ignore send failure on closing socket
			}
		}
	}, []);

	const sendInput = useCallback(
		(data: string) => {
			if (!data) return;
			if (hostMode === "local") {
				const sid = localSessionIdRef.current;
				if (sid) void writeTerminal(sid, data).catch(() => undefined);
			} else {
				sendWsJson({ type: "input", data });
			}
		},
		[hostMode, sendWsJson, writeTerminal],
	);

	const sendResize = useCallback(
		(cols: number, rows: number) => {
			if (cols < 2 || rows < 2) return;
			if (hostMode === "local") {
				const sid = localSessionIdRef.current;
				if (sid) void resizeTerminal(sid, cols, rows).catch(() => undefined);
			} else {
				sendWsJson({ type: "resize", cols, rows });
			}
		},
		[hostMode, resizeTerminal, sendWsJson],
	);

	const writeChunkToTerminal = useCallback(
		(chunk: string) => {
			if (!chunk) return;
			const term = termRef.current;
			if (!term) {
				if (xtermPendingRef.current) {
					pendingChunksRef.current.push(chunk);
					return;
				}
				setFallbackOutput(prev => {
					const next = prev + chunk;
					return next.length > MAX_FALLBACK_OUTPUT_CHARS ? next.slice(-MAX_FALLBACK_OUTPUT_CHARS) : next;
				});
				return;
			}
			const bytes = chunk.length;
			unrenderedBytesRef.current += bytes;
			if (
				hostMode !== "local" &&
				!backpressurePausedRef.current &&
				unrenderedBytesRef.current >= HIGH_WATERMARK_BYTES
			) {
				backpressurePausedRef.current = true;
				sendWsJson({ type: "pause" });
			}
			term.write(chunk, () => {
				unrenderedBytesRef.current = Math.max(0, unrenderedBytesRef.current - bytes);
				if (
					hostMode !== "local" &&
					backpressurePausedRef.current &&
					unrenderedBytesRef.current <= LOW_WATERMARK_BYTES
				) {
					backpressurePausedRef.current = false;
					sendWsJson({ type: "resume" });
				}
			});
		},
		[hostMode, sendWsJson],
	);

	// Keep live PTY sessions alive across workspace switches; only refit xterm when returning to view (#95).
	useEffect(() => {
		if (!workspaceActive || disabled) return;
		const raf = window.requestAnimationFrame(() => {
			if (!fitRef.current || !containerRef.current) return;
			if (containerRef.current.clientWidth === 0 || containerRef.current.clientHeight === 0) return;
			try {
				fitRef.current.fit();
			} catch {
				// ignore fit errors when hidden
			}
		});
		return () => window.cancelAnimationFrame(raf);
	}, [workspaceActive, disabled]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: connectNonce & connectionBaseUrl intentionally force a clean PTY reconnect
	useEffect(() => {
		if (disabled) {
			setStatus("disconnected");
			return;
		}
		let cancelled = false;
		setStatus("connecting");
		setExitCode(null);
		setError(null);
		setFallbackOutput("");
		pendingChunksRef.current = [];
		unrenderedBytesRef.current = 0;
		backpressurePausedRef.current = false;

		let term: XTerm | null = null;
		let fit: FitAddon | null = null;
		let search: SearchAddon | null = null;
		let observer: ResizeObserver | null = null;
		let unsubLocalEvents: (() => void) | null = null;

		const hostEl = containerRef.current;
		const canMountXterm = Boolean(hostEl && typeof self !== "undefined");
		if (canMountXterm && hostEl) {
			xtermPendingRef.current = true;
			void loadBotXterm()
				.then(runtime => {
					if (cancelled || !mountedRef.current || !containerRef.current) return;
					try {
						const styles =
							typeof getComputedStyle === "function" ? getComputedStyle(document.documentElement) : null;
						term = new runtime.Terminal({
							cols: 80,
							rows: 22,
							fontFamily: styles?.getPropertyValue("--font-mono").trim() || "monospace",
							fontSize: useTerminalsStore.getState().fontSize,
							lineHeight: 1.15,
							cursorBlink: true,
							scrollback: 5_000,
							theme: terminalTheme(),
							linkHandler: terminalLinkHandler,
						});
						fit = new runtime.FitAddon();
						search = new runtime.SearchAddon();
						term.loadAddon(fit);
						term.loadAddon(search);
						registerTerminalLinks(term);
						term.open(containerRef.current);
						try {
							fit.fit();
						} catch {
							// Hidden container fits on next ResizeObserver tick
						}
						term.onData(data => sendInput(data));
						term.onBinary(data => sendInput(data));
						term.onResize(({ cols, rows }) => sendResize(cols, rows));
						termRef.current = term;
						fitRef.current = fit;
						searchRef.current = search;
						xtermPendingRef.current = false;
						setFallbackMode(false);
						const queued = pendingChunksRef.current.splice(0);
						for (const chunk of queued) {
							writeChunkToTerminal(chunk);
						}
						if (term.cols !== 80 || term.rows !== 22) {
							sendResize(term.cols, term.rows);
						}

						if (typeof ResizeObserver !== "undefined") {
							observer = new ResizeObserver(() => {
								if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
								resizeTimerRef.current = window.setTimeout(() => {
									resizeTimerRef.current = null;
									if (cancelled || !fitRef.current || !containerRef.current) return;
									if (containerRef.current.clientWidth === 0 || containerRef.current.clientHeight === 0)
										return;
									try {
										fitRef.current.fit();
									} catch {
										// ignore fit errors when detached
									}
								}, 80);
							});
							observer.observe(containerRef.current);
						}
					} catch {
						xtermPendingRef.current = false;
						termRef.current = null;
						fitRef.current = null;
						searchRef.current = null;
						setFallbackMode(true);
						const queued = pendingChunksRef.current.splice(0);
						if (queued.length > 0) {
							setFallbackOutput(prev => (prev + queued.join("")).slice(-MAX_FALLBACK_OUTPUT_CHARS));
						}
					}
				})
				.catch(() => {
					if (cancelled || !mountedRef.current) return;
					xtermPendingRef.current = false;
					termRef.current = null;
					fitRef.current = null;
					searchRef.current = null;
					setFallbackMode(true);
					const queued = pendingChunksRef.current.splice(0);
					if (queued.length > 0) {
						setFallbackOutput(prev => (prev + queued.join("")).slice(-MAX_FALLBACK_OUTPUT_CHARS));
					}
				});
		} else {
			xtermPendingRef.current = false;
			setFallbackMode(true);
		}

		const initialCols = 80;
		const initialRows = 22;

		const earlyLocalEvents: BotTerminalEvent[] = [];

		if (hostMode === "local") {
			const dispatchLocalEvent = (evt: BotTerminalEvent) => {
				if (evt.type === "output" && evt.data) {
					writeChunkToTerminal(evt.data);
				} else if (evt.type === "exit") {
					setExitCode(typeof evt.exitCode === "number" ? evt.exitCode : 0);
					setStatus("exited");
				} else if (evt.type === "error") {
					setError(evt.error || t("bots.error.generic"));
					setStatus("disconnected");
				}
			};
			// Subscribe BEFORE openTerminal() so early prompt/banner frames emitted before IPC returns are buffered and replayed.
			unsubLocalEvents = onTerminalEvent(evt => {
				if (cancelled || !mountedRef.current) return;
				const activeSid = localSessionIdRef.current;
				if (activeSid === null) {
					if (earlyLocalEvents.length < 256) {
						earlyLocalEvents.push(evt);
					}
					return;
				}
				if (evt.sessionId !== activeSid) return;
				dispatchLocalEvent(evt);
			});
			void openTerminal(botId, { cols: initialCols, rows: initialRows })
				.then(opened => {
					if (cancelled || !mountedRef.current) {
						earlyLocalEvents.length = 0;
						void closeTerminal(opened.sessionId).catch(() => undefined);
						return;
					}
					localSessionIdRef.current = opened.sessionId;
					setStatus("connected");
					if (termRef.current && (termRef.current.cols !== initialCols || termRef.current.rows !== initialRows)) {
						sendResize(termRef.current.cols, termRef.current.rows);
					}
					for (const queuedEvt of earlyLocalEvents.splice(0)) {
						if (queuedEvt.sessionId === opened.sessionId) {
							dispatchLocalEvent(queuedEvt);
						}
					}
				})
				.catch(err => {
					earlyLocalEvents.length = 0;
					if (!cancelled && mountedRef.current) {
						setError(botErrorMessage(err));
						setStatus("disconnected");
					}
				});
		} else {
			void createTerminalWsUrl(botId, { cols: initialCols, rows: initialRows })
				.then(({ wsUrl }) => {
					if (cancelled || !mountedRef.current) return;
					const ws = new WebSocket(wsUrl);
					wsRef.current = ws;
					ws.onopen = () => {
						if (cancelled || !mountedRef.current) return;
						setStatus("connected");
						if (
							termRef.current &&
							(termRef.current.cols !== initialCols || termRef.current.rows !== initialRows)
						) {
							sendResize(termRef.current.cols, termRef.current.rows);
						}
					};
					ws.onmessage = event => {
						if (cancelled || !mountedRef.current) return;
						const raw = typeof event.data === "string" ? event.data : "";
						if (!raw) return;
						try {
							const msg = JSON.parse(raw) as {
								type?: string;
								data?: string;
								exitCode?: number;
								error?: string;
							};
							if (msg.type === "output" && typeof msg.data === "string") {
								writeChunkToTerminal(msg.data);
							} else if (msg.type === "exit") {
								setExitCode(typeof msg.exitCode === "number" ? msg.exitCode : 0);
								setStatus("exited");
							} else if (msg.type === "error") {
								setError(msg.error || t("bots.error.generic"));
							}
						} catch {
							writeChunkToTerminal(raw);
						}
					};
					ws.onerror = () => {
						if (!cancelled && mountedRef.current) {
							setError(t("bots.error.generic"));
						}
					};
					ws.onclose = () => {
						if (!cancelled && mountedRef.current) {
							setStatus(prev => (prev === "exited" ? "exited" : "disconnected"));
						}
					};
				})
				.catch(err => {
					if (!cancelled && mountedRef.current) {
						setError(botErrorMessage(err));
						setStatus("disconnected");
					}
				});
		}

		return () => {
			cancelled = true;
			earlyLocalEvents.length = 0;
			if (resizeTimerRef.current !== null) {
				window.clearTimeout(resizeTimerRef.current);
				resizeTimerRef.current = null;
			}
			observer?.disconnect();
			unsubLocalEvents?.();
			const sid = localSessionIdRef.current;
			localSessionIdRef.current = null;
			if (sid) {
				void closeTerminal(sid).catch(() => undefined);
			}
			const ws = wsRef.current;
			wsRef.current = null;
			if (ws) {
				try {
					ws.close();
				} catch {
					// ignore close errors
				}
			}
			termRef.current = null;
			fitRef.current = null;
			searchRef.current = null;
			xtermPendingRef.current = false;
			pendingChunksRef.current = [];
			try {
				term?.dispose();
			} catch {
				// ignore dispose errors
			}
		};
	}, [
		botId,
		closeTerminal,
		connectNonce,
		connectionBaseUrl,
		createTerminalWsUrl,
		disabled,
		hostMode,
		onTerminalEvent,
		openTerminal,
		sendInput,
		sendResize,
		t,
		writeChunkToTerminal,
	]);

	const handleClear = () => {
		termRef.current?.clear();
		setFallbackOutput("");
	};

	const statusLabel =
		status === "connected"
			? t("bots.terminal.connected")
			: status === "connecting"
				? t("bots.terminal.connecting")
				: status === "exited"
					? t("bots.terminal.exited", { code: exitCode ?? 0 })
					: t("bots.terminal.disconnected");

	return (
		<div data-bot-terminal-pane={botId} className="flex flex-col gap-2">
			<div className="flex flex-wrap items-center justify-between gap-1.5">
				<div className="flex items-center gap-1.5 text-omp-xxs">
					<TerminalIcon size={12} className="shrink-0 text-(--omp-accent)" />
					<span
						data-bot-terminal-status={status}
						className={cx(
							"rounded-full px-1.5 py-0.5 font-medium",
							status === "connected"
								? "bg-(--omp-success-dim) text-(--omp-success)"
								: status === "connecting"
									? "bg-(--omp-accent-dim) text-(--omp-accent)"
									: "bg-(--omp-selected-bg) text-(--omp-muted)",
						)}
					>
						{statusLabel}
					</span>
				</div>
				<div className="flex flex-wrap items-center gap-1">
					<Button
						type="button"
						size="sm"
						variant="ghost"
						data-bot-terminal-ctrlc=""
						disabled={status !== "connected"}
						title={t("bots.terminal.ctrlC")}
						onClick={() => sendInput("\x03")}
					>
						Ctrl+C
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						data-bot-terminal-search-toggle=""
						aria-expanded={searchOpen}
						aria-label={t("bots.terminal.findPlaceholder")}
						title={t("bots.terminal.findPlaceholder")}
						onClick={() => setSearchOpen(prev => !prev)}
					>
						<Search size={11} />
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						data-bot-terminal-clear=""
						aria-label={t("bots.terminal.clear")}
						title={t("bots.terminal.clear")}
						onClick={handleClear}
					>
						<Eraser size={11} />
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						data-bot-terminal-reconnect=""
						disabled={disabled}
						aria-label={t("bots.terminal.reconnect")}
						title={t("bots.terminal.reconnect")}
						onClick={() => setConnectNonce(n => n + 1)}
					>
						<RotateCw size={11} />
					</Button>
				</div>
			</div>

			{searchOpen && (
				<div className="flex items-center gap-1">
					<Input
						fieldSize="xs"
						data-bot-terminal-search-input=""
						data-owns-escape=""
						wrapperClassName="min-w-0 flex-1"
						value={searchQuery}
						onChange={event => {
							const next = event.target.value;
							setSearchQuery(next);
							if (next.trim()) searchRef.current?.findNext(next);
						}}
						onKeyDown={event => {
							if (isImeKeyEvent(event.nativeEvent)) return;
							if (event.key === "Enter" && searchQuery.trim()) {
								event.preventDefault();
								if (event.shiftKey) searchRef.current?.findPrevious(searchQuery);
								else searchRef.current?.findNext(searchQuery);
							} else if (event.key === "Escape") {
								event.preventDefault();
								event.stopPropagation();
								event.nativeEvent.stopImmediatePropagation?.();
								setSearchOpen(false);
							}
						}}
						placeholder={t("bots.terminal.findPlaceholder")}
						className="min-h-7"
					/>
					<button
						type="button"
						aria-label={t("common.previous")}
						onClick={() => searchQuery.trim() && searchRef.current?.findPrevious(searchQuery)}
						className="rounded p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<ChevronUp size={12} />
					</button>
					<button
						type="button"
						aria-label={t("common.next")}
						onClick={() => searchQuery.trim() && searchRef.current?.findNext(searchQuery)}
						className="rounded p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<ChevronDown size={12} />
					</button>
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={() => setSearchOpen(false)}
						className="rounded p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<X size={12} />
					</button>
				</div>
			)}

			{error && <BotActionError message={error} onDismiss={() => setError(null)} />}

			<div
				ref={containerRef}
				className={cx(
					"h-56 w-full overflow-hidden rounded-lg border border-(--omp-border) bg-(--omp-code-bg,var(--omp-input-bg)) p-1.5",
					fallbackMode && "hidden",
				)}
			/>
			{fallbackMode && (
				<pre
					data-bot-terminal-fallback=""
					className="h-56 w-full overflow-auto rounded-lg border border-(--omp-border) bg-(--omp-input-bg) p-2 font-mono text-omp-xxs whitespace-pre-wrap break-all text-(--omp-text)"
				>
					{fallbackOutput}
				</pre>
			)}
		</div>
	);
});
