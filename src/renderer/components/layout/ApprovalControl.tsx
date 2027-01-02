/**
 * Composer approval-mode control (Codex-style "full access" chip): shows the
 * current tool-approval mode and switches it at RUNTIME via the shared settings
 * store (`setApprovalMode` → `set_setting("tools.approvalMode", …)`), which the
 * agent reads fresh on every approval decision — applies immediately, no
 * sidecar restart. The dropdown renders in a portal so the composer's
 * overflow-hidden never clips it.
 */

import { Check, ChevronDown, RotateCcw, ShieldCheck } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { type ApprovalMode, useSettingsStore } from "../../stores/settings";
import { ConfirmDialog } from "../common";

const MODES: ApprovalMode[] = ["yolo", "write", "always-ask", "always-ask-cached"];

export function YoloConfirmDialog({
	open,
	onCancel,
	onConfirm,
}: {
	open: boolean;
	onCancel: () => void;
	onConfirm: () => void;
}) {
	const t = useT();
	return (
		<ConfirmDialog
			confirmLabel={t("input.approval.yoloConfirmAction")}
			message={t("input.approval.yoloConfirmBody")}
			onCancel={onCancel}
			onConfirm={onConfirm}
			open={open}
			title={t("input.approval.yoloConfirmTitle")}
			warning={t("input.approval.yoloConfirmWarning")}
		/>
	);
}

export function ApprovalControl({ onRequestYoloConfirm }: { onRequestYoloConfirm?: () => void } = {}) {
	const t = useT();
	const mode = useSettingsStore(s => s.approvalMode);
	const overridden = useSettingsStore(s => s.approvalModeOverridden);
	const setApprovalMode = useSettingsStore(s => s.setApprovalMode);
	const resetApprovalModeOverride = useSettingsStore(s => s.resetApprovalModeOverride);
	const [open, setOpen] = useState(false);
	const [pendingYolo, setPendingYolo] = useState(false);
	const { mounted, closing } = useOverlayPresence(open);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);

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

	// Close on outside pointer press, and consume Escape (focus restored to
	// the trigger) so it cannot fall through to the global abort handler.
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
		const items = Array.from(
			menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"], [role="menuitem"]') ?? [],
		);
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

	const baseTitle = t("input.approval.title", { mode: t(`input.approval.${mode}`) });
	const triggerTitle = overridden ? `${baseTitle} (${t("approval.sessionOverridden")})` : baseTitle;

	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				aria-expanded={open}
				aria-haspopup="menu"
				onClick={() => setOpen(value => !value)}
				title={triggerTitle}
				className="omp-pressable flex h-8 items-center gap-1.5 rounded-full px-2.5 text-omp-md font-medium text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)]"
			>
				<ShieldCheck size={14} className={mode === "yolo" ? "text-[var(--omp-warning)]" : undefined} />
				<span className="omp-composer-control-label hidden sm:inline">{t(`input.approval.${mode}`)}</span>
				{overridden ? (
					<span
						aria-label={t("approval.sessionOverridden")}
						className="size-1.5 shrink-0 rounded-full bg-[var(--omp-accent)]"
						title={t("approval.sessionOverridden")}
					/>
				) : null}
				<ChevronDown size={12} className="shrink-0 text-[var(--omp-dim)]" />
			</button>

			{!onRequestYoloConfirm && (
				<YoloConfirmDialog
					onCancel={() => setPendingYolo(false)}
					onConfirm={() => {
						setPendingYolo(false);
						void setApprovalMode("yolo");
					}}
					open={pendingYolo}
				/>
			)}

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
							<div className="mb-1 flex items-center justify-between gap-2 border-b border-[var(--omp-border-muted)] px-2.5 py-1.5">
								<span className="text-omp-xs font-medium text-[var(--omp-dim)]">
									{t("approval.sessionScope")}
								</span>
								{overridden ? (
									<span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--omp-border-accent)] px-1.5 py-0.5 text-omp-xxs font-medium text-[var(--omp-accent)]">
										<span aria-hidden="true" className="size-1.5 rounded-full bg-[var(--omp-accent)]" />
										{t("approval.sessionOverridden")}
									</span>
								) : null}
							</div>
							{MODES.map(option => {
								const active = option === mode;
								return (
									<button
										key={option}
										type="button"
										role="menuitemradio"
										aria-checked={active}
										onClick={() => {
											setOpen(false);
											// Dropping to a stricter mode is safe at any time; opening
											// full access removes every remaining prompt for a session that
											// may be mid-run, so it asks first.
											if (option === "yolo" && mode !== "yolo") {
												if (onRequestYoloConfirm) onRequestYoloConfirm();
												else setPendingYolo(true);
											} else {
												void setApprovalMode(option);
											}
										}}
										className="omp-pressable flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-[var(--omp-selected-bg)]"
									>
										<span className="mt-0.5 w-4 shrink-0 text-[var(--omp-accent)]">
											{active ? <Check size={14} /> : null}
										</span>
										<span className="min-w-0 flex-1">
											<span
												className={cx(
													"block text-omp-md font-medium",
													active ? "text-[var(--omp-text)]" : "text-[var(--omp-muted)]",
												)}
											>
												{t(`input.approval.${option}`)}
											</span>
											<span className="block text-omp-sm leading-snug text-[var(--omp-dim)]">
												{t(`input.approval.${option}.desc`)}
											</span>
										</span>
									</button>
								);
							})}
							{overridden ? (
								<div className="mt-1 border-t border-[var(--omp-border-muted)] pt-1">
									<button
										type="button"
										role="menuitem"
										onClick={() => {
											setOpen(false);
											void resetApprovalModeOverride();
										}}
										className="omp-pressable flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-omp-sm text-[var(--omp-muted)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
									>
										<RotateCcw size={13} className="shrink-0" />
										<span>{t("approval.resetDefault")}</span>
									</button>
								</div>
							) : null}
						</div>,
						document.body,
					)
				: null}
		</>
	);
}
