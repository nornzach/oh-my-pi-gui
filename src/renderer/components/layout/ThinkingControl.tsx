/**
 * Composer thinking-level control (Codex/Claude Code-style effort picker):
 * an explicit menu of every selector the ACTIVE MODEL supports — off, auto,
 * and the model's own effort ladder from get_state — with the current
 * selector checked. Replaces the blind click-to-cycle chip, which jumped to
 * an unspecified next value and offered no way to pick `auto` or go back.
 *
 * Data comes from the model store (`thinkingConfigured`, `availableThinkingLevels`,
 * hydrated from get_state and thinking_level_changed events); selection goes
 * through `set_thinking_level`, which the agent resolves/clamps per model.
 * The dropdown renders in a portal so the composer's overflow-hidden never
 * clips it (same pattern as ApprovalControl).
 */

import { Brain, Check, ChevronDown } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type RpcThinkingLevelState, THINKING_LEVEL_VALUES, type ThinkingLevel } from "../../../shared/rpc-types";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useTabRpc } from "../../lib/tab-rpc";
import { type ModelStore, useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { sessionRuntimeStore, useRuntimeTabId } from "../../stores/session-runtime-context";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";

type ThinkingSelector = ThinkingLevel | "auto";

const THINKING_SELECTOR_ORDER: readonly ThinkingSelector[] = [
	"off",
	"auto",
	...THINKING_LEVEL_VALUES.filter(level => level !== "off"),
];

/** Menu order: off (when supported), auto, then the model's ladder (already ascending). */
function menuOptions(available: ThinkingLevel[], selectors: (ThinkingLevel | "auto")[] | null): ThinkingSelector[] {
	if (selectors !== null) {
		const allowed = new Set<string>(selectors);
		return THINKING_SELECTOR_ORDER.filter(option => allowed.has(option));
	}
	// Legacy sidecar fallback (no `get_state.thinkingLevels`): build from uncapped `available`.
	const ladder = THINKING_LEVEL_VALUES.filter(level => level !== "off" && available.includes(level));
	return ["off", "auto", ...ladder];
}

export function ThinkingControl() {
	const t = useT();
	const rpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const modelStore = sessionRuntimeStore<ModelStore>(tabId, "model");
	const thinkingLevel = useModelStore(s => s.thinkingLevel);
	const configured = useModelStore(s => s.thinkingConfigured);
	const available = useModelStore(s => s.availableThinkingLevels);
	const selectors = useModelStore(s => s.thinkingLevels);
	const [open, setOpen] = useState(false);
	const { mounted, closing } = useOverlayPresence(open);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);

	const current: ThinkingSelector = configured ?? thinkingLevel ?? "off";
	const options = menuOptions(available, selectors);
	const supportsThinking = selectors !== null ? options.length > 0 : available.length > 0;

	// Position the portal menu above the trigger whenever it opens.
	useLayoutEffect(() => {
		if (!open || !triggerRef.current) return;
		const rect = triggerRef.current.getBoundingClientRect();
		const viewportWidth =
			Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : rect.left + 264;
		const viewportHeight =
			Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : rect.top;
		setPos({
			left: Math.max(8, Math.min(rect.left, viewportWidth - 264)),
			bottom: viewportHeight - rect.top + 6,
		});
	}, [open]);

	// Close on outside pointer press, and consume Escape: an open dropdown must
	// swallow the key (with focus restored to the trigger) instead of letting
	// the global handler abort a running turn.
	useEffect(() => {
		if (!open) return;
		const onDown = (event: PointerEvent) => {
			const target = event.target as Node;
			if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
			setOpen(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event)) return;
			if (event.key !== "Escape") return;
			if (document.querySelector('[role="dialog"]')) return;
			event.preventDefault();
			event.stopImmediatePropagation();
			setOpen(false);
			triggerRef.current?.focus();
		};
		document.addEventListener("pointerdown", onDown);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("pointerdown", onDown);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [open]);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		const frame = requestAnimationFrame(() => {
			if (cancelled) return;
			menuRef.current?.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-checked="true"]')?.focus();
		});
		return () => {
			cancelled = true;
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
		};
	}, [open]);

	const moveMenuFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
		if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
		const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]') ?? []);
		if (items.length === 0) return;
		event.preventDefault();
		const current = items.indexOf(document.activeElement as HTMLButtonElement);
		const next =
			event.key === "Home"
				? 0
				: event.key === "End"
					? items.length - 1
					: (current + (event.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
		items[next]?.focus();
	};

	const select = (level: ThinkingSelector) => {
		setOpen(false);
		const fallbackTabId = useTabsStore.getState().activeTabId;
		const fallbackSessionId = useSessionStore.getState().sessionId;
		void rpc
			.setThinkingLevel(level)
			.then(res => {
				if (!res.success) {
					toast({ variant: "error", title: t("input.thinking.failed"), message: res.error });
					return;
				}
				// The receipt is authoritative after model support / session-ceiling
				// clamps. Apply it directly so a missed/batched event cannot leave the
				// selector visually stuck on its previous value.
				const state = res.data as RpcThinkingLevelState | undefined;
				if (!state) return;
				if (
					!modelStore &&
					(useTabsStore.getState().activeTabId !== fallbackTabId ||
						useSessionStore.getState().sessionId !== fallbackSessionId)
				)
					return;
				(modelStore ?? useModelStore).setState({
					thinkingLevel: state.thinkingLevel,
					thinkingConfigured: state.thinkingConfigured,
				});
			})
			.catch(error => {
				toast({ variant: "error", title: t("input.thinking.failed"), message: String(error) });
			});
	};

	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				aria-expanded={open}
				aria-haspopup="menu"
				onClick={() => setOpen(value => !value)}
				title={t("input.thinking", { level: t(`input.thinking.name.${current}`) })}
				className="omp-pressable flex h-8 items-center gap-1.5 rounded-full px-2.5 text-omp-md font-medium hover:bg-[var(--omp-selected-bg)]"
				style={{ color: `var(--omp-thinking-${thinkingLevel ?? "off"})` }}
			>
				<Brain size={14} />
				<span className="omp-composer-control-label hidden sm:inline">{t(`input.thinking.name.${current}`)}</span>
				<ChevronDown size={12} className="shrink-0 text-[var(--omp-dim)]" />
			</button>

			{mounted && pos
				? createPortal(
						<div
							ref={menuRef}
							style={{ left: pos.left, bottom: pos.bottom }}
							aria-hidden={closing || undefined}
							data-yields-to-dialog=""
							role={closing ? "presentation" : "menu"}
							onKeyDown={moveMenuFocus}
							inert={closing}
							className={cx(
								"fixed z-[100] w-64 overflow-hidden rounded-xl border border-[var(--omp-border)] bg-[var(--omp-panel-bg)] p-1 shadow-[var(--omp-shadow-md)]",
								closing ? "omp-scale-out pointer-events-none" : "omp-pop-in",
							)}
						>
							{supportsThinking ? (
								options.map(option => {
									const active = option === current;
									return (
										<button
											key={option}
											type="button"
											role="menuitemradio"
											aria-checked={active}
											onClick={() => select(option)}
											className="omp-pressable flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--omp-selected-bg)]"
										>
											<span className="mt-0.5 w-4 shrink-0 text-[var(--omp-accent)]">
												{active ? <Check size={14} /> : null}
											</span>
											<span className="min-w-0 flex-1">
												<span
													className={cx(
														"block font-mono text-omp-md font-medium",
														!active && "text-[var(--omp-muted)]",
													)}
													style={
														option === "auto" ? undefined : { color: `var(--omp-thinking-${option})` }
													}
												>
													{t(`input.thinking.name.${option}`)}
												</span>
												<span className="block text-omp-sm leading-snug text-[var(--omp-dim)]">
													{t(`input.thinking.level.${option}`)}
												</span>
											</span>
										</button>
									);
								})
							) : (
								<div className="px-2.5 py-2 text-omp-md text-[var(--omp-muted)]">
									{t("input.thinking.unsupported")}
								</div>
							)}
						</div>,
						document.body,
					)
				: null}
		</>
	);
}
