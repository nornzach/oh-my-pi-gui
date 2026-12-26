/**
 * Overlay + centered panel. Backdrop click and Escape close; focus is trapped
 * while open and restored to the previously focused element on close.
 */

import { ArrowLeft, X } from "lucide-react";
import { createContext, type ReactNode, useContext, useEffect, useId, useRef } from "react";
import { createPortal } from "react-dom";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useUiStore } from "../../stores/ui";
import {
	DIALOG_FOCUSABLE,
	DIALOG_OVERLAY_Z,
	handOffRestoreTarget,
	hasBlockingPopup,
	isTopmostDialog,
	registerDialogLayer,
	trapDialogTab,
} from "./dialog-layer";

export type ModalSize = "sm" | "md" | "lg" | "full" | "picker";

/** Overlay alignment: centered (default) or top-anchored (command-palette style). */
export type ModalPlacement = "center" | "top";

const SIZE_CLASSES: Record<ModalSize, string> = {
	sm: "omp-dialog-size-sm",
	md: "omp-dialog-size-md",
	lg: "omp-dialog-size-lg",
	full: "omp-dialog-size-full",
	picker: "omp-dialog-size-picker",
};

export interface ModalProps {
	open: boolean;
	/** The outer surface of a management page can be embedded in the workspace. */
	dockable?: boolean;
	onClose: () => void;
	title?: ReactNode;
	size?: ModalSize;
	/** Hide the title bar entirely (chromeless dialogs like the command palette). */
	chromeless?: boolean;
	/** Overlay alignment: centered (default) or top-anchored palette style. */
	placement?: ModalPlacement;
	/** Accessible name for the dialog (required when chromeless — no visible title). */
	ariaLabel?: string;
	/** Extra classes for the panel. */
	panelClassName?: string;
	/**
	 * Body container classes. Defaults to `px-5 py-4` so the body aligns with the
	 * title bar (also px-5). Pass "p-0" for dialogs that manage their own inner
	 * layout (Settings, chromeless pickers, tree/hub windows).
	 */
	bodyClassName?: string;
	/**
	 * Initial focus target when opening: `"first"` (default) focuses the first
	 * focusable control inside the modal; `"panel"` focuses the dialog panel
	 * itself (`tabIndex={-1}`) so Space/Enter cannot accidentally trigger Close
	 * or an action button while Tab still enters controls and Escape cancels.
	 */
	initialFocus?: "first" | "panel";
	children: ReactNode;
}

export const WorkspacePageContext = createContext(false);

export function Modal(props: ModalProps) {
	const inWorkspace = useContext(WorkspacePageContext);
	return inWorkspace && props.dockable ? <WorkspacePage {...props} /> : <OverlayModal {...props} />;
}

function WorkspacePage({ open, onClose, title, ariaLabel, bodyClassName = "px-4 py-3", children }: ModalProps) {
	const t = useT();
	const titleId = useId();
	const sectionRef = useRef<HTMLElement>(null);
	const workspaceReturnSettingsTab = useUiStore(state => state.workspaceReturnSettingsTab);
	const workspaceReturnBots = useUiStore(state => state.workspaceReturnBots);
	const hasReturnTarget = workspaceReturnSettingsTab !== null || workspaceReturnBots;
	const backLabel = workspaceReturnSettingsTab
		? t("settings.backToSettings")
		: workspaceReturnBots
			? t("settings.backToBots")
			: t("settings.backToChat");
	const handleBack = () => {
		if (hasReturnTarget) {
			useUiStore.getState().returnFromWorkspacePage();
			return;
		}
		onClose();
	};
	useEffect(() => {
		if (!open) return;
		const section = sectionRef.current;
		const previous = document.activeElement;
		section?.focus({ preventScroll: true });
		return () => {
			if (section?.contains(document.activeElement) && previous instanceof HTMLElement && previous.isConnected) {
				previous.focus({ preventScroll: true });
			}
		};
	}, [open]);
	if (!open) return null;
	return (
		<section
			aria-label={ariaLabel}
			aria-labelledby={title ? titleId : undefined}
			className="flex h-full min-h-0 min-w-0 flex-col outline-none"
			ref={sectionRef}
			tabIndex={-1}
			onKeyDown={event => {
				if (
					event.key === "Escape" &&
					!event.defaultPrevented &&
					!isImeKeyEvent(event) &&
					!(event.target as Partial<Element> | null)?.closest?.("[data-owns-escape]") &&
					!hasBlockingPopup(null)
				) {
					event.preventDefault();
					event.stopPropagation();
					handleBack();
				}
			}}
		>
			<header className="omp-workspace-page-header flex h-10 shrink-0 items-center gap-2.5 border-b border-(--omp-border-muted) px-4">
				<button
					aria-label={backLabel}
					title={backLabel}
					className="flex h-7 shrink-0 items-center gap-1.5 rounded-lg px-2 text-omp-sm text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					onClick={handleBack}
					type="button"
				>
					<ArrowLeft aria-hidden="true" size={14} />
					<span className="truncate">{backLabel}</span>
				</button>
				<span aria-hidden="true" className="h-3.5 w-px shrink-0 bg-(--omp-border-muted)" />
				<h2 id={titleId} className="min-w-0 truncate text-omp-lg font-semibold">
					{title}
				</h2>
			</header>
			<div className={`omp-docked-page-content min-h-0 min-w-0 flex-1 overflow-auto ${bodyClassName}`}>
				{/* Confirmation and editor modals belonging to this page keep their own overlay. */}
				<WorkspacePageContext.Provider value={false}>{children}</WorkspacePageContext.Provider>
			</div>
		</section>
	);
}

function OverlayModal({
	open,
	onClose,
	title,
	size = "md",
	chromeless,
	placement = "center",
	ariaLabel,
	panelClassName,
	bodyClassName = "px-5 py-4",
	initialFocus = "first",
	children,
}: ModalProps) {
	const t = useT();
	const titleId = useId();
	const panelRef = useRef<HTMLDivElement>(null);
	const restoreRef = useRef<HTMLElement | null>(null);
	const onCloseRef = useRef(onClose);
	// Exit phase lives in the shared overlay-presence hook: `mounted` — not `open` —
	// gates the portal, the phase starts in the SAME commit's effect while the panel
	// is still in the DOM, and reduced motion skips straight to unmount.
	const { mounted, closing } = useOverlayPresence(open);
	onCloseRef.current = onClose;

	// What actually animates out. A dialog whose payload clears on close rebuilds
	// its children from `null`, so the fading panel would collapse to an empty box;
	// holding the tree from the last open commit lets callers drop their own
	// `if (!payload) return null` gate and pass `open` instead.
	const shownRef = useRef<{ ariaLabel?: string; body: ReactNode; title: ReactNode } | null>(null);
	if (open) shownRef.current = { ariaLabel, body: children, title };
	const shown = shownRef.current;

	// Focus + keyboard + layer scope all live with `open`: the layer releases
	// the moment close begins, handing Escape to the dialog beneath even while
	// this one plays its exit animation (unmounted after OVERLAY_EXIT_MS).
	useEffect(() => {
		if (!open) return;
		const unregisterLayer = registerDialogLayer(panelRef.current);
		restoreRef.current = handOffRestoreTarget(
			panelRef.current,
			document.activeElement instanceof HTMLElement ? document.activeElement : null,
		);
		const panel = panelRef.current;
		const active = document.activeElement;
		// Preserve a caller-autofocused control inside the new dialog, but never
		// leave focus on its trigger or on a dialog now covered by this one.
		if (!(active instanceof HTMLElement && panel?.contains(active))) {
			const target =
				initialFocus === "panel" ? panel : (panel?.querySelector<HTMLElement>(DIALOG_FOCUSABLE) ?? panel);
			target?.focus();
		}

		const onKeyDown = (event: KeyboardEvent) => {
			// A live IME composition owns Escape (candidate dismissal). Chromium can
			// retain the legacy 229 code after composition ends; an explicitly resolved
			// Escape with isComposing=false must still close the dialog.
			if (event.defaultPrevented || isImeKeyEvent(event)) return;
			// Include fullscreen/custom dialogs that do not use Modal in the layer
			// decision; a modal hidden beneath Settings must remain untouched.
			if (!isTopmostDialog(panel)) return;
			if (event.key === "Escape") {
				// An inline editor, enum dropdown, or context menu owns Escape; the
				// next Escape, with focus back on the dialog, closes it.
				if ((event.target as Partial<Element> | null)?.closest?.("[data-owns-escape]")) return;
				if (hasBlockingPopup(panel)) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				event.stopPropagation();
				onCloseRef.current();
				return;
			}
			trapDialogTab(event, panel);
		};

		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("keydown", onKeyDown, true);
			const wasTopmost = isTopmostDialog(panel);
			unregisterLayer();
			if (wasTopmost && restoreRef.current?.isConnected) restoreRef.current.focus();
		};
	}, [open, initialFocus]);

	// Render on the opening commit so the focus/layer effect sees a real panel.
	// `mounted` only extends the closing phase for the exit animation.
	if (!mounted || !shown) return null;

	return createPortal(
		<div
			className={`omp-dialog-overlay ${closing ? "omp-fade-out" : "omp-fade-in"} fixed inset-0 ${DIALOG_OVERLAY_Z} flex justify-center bg-(--omp-overlay-bg) p-4 ${placement === "top" ? "items-start pt-[12dvh]" : "items-center"}`}
			inert={closing}
			onMouseDown={event => {
				if (closing || event.button !== 0) return;
				if (event.target === event.currentTarget) onClose();
			}}
			role="presentation"
		>
			<div
				aria-label={shown.ariaLabel ?? (typeof shown.title === "string" ? shown.title : undefined)}
				aria-labelledby={!chromeless && shown.title ? titleId : undefined}
				aria-modal={!closing}
				className={`omp-dialog-panel ${closing ? "omp-scale-out" : "omp-scale-in"} flex flex-col overflow-hidden rounded-2xl border border-(--omp-modal-border) bg-(--omp-modal-bg) shadow-(--omp-shadow-lg) outline-none ${SIZE_CLASSES[size]} ${panelClassName ?? ""}`.trim()}
				onKeyDown={event => {
					if (event.key === "Escape") event.stopPropagation();
				}}
				ref={panelRef}
				// An exiting panel drops out of the dialog role: isTopmostDialog's
				// DOM fallback must not treat the animating portal as a covering
				// layer, or Escape cannot reach the dialog beneath.
				role={closing ? "presentation" : "dialog"}
				tabIndex={-1}
			>
				{!chromeless && (
					<div className="flex shrink-0 items-center justify-between gap-3 border-b border-(--omp-border-muted) px-5 py-3.5">
						<div
							id={titleId}
							className="min-w-0 truncate text-omp-xl font-semibold tracking-[-0.01em] text-(--omp-text)"
						>
							{shown.title}
						</div>
						<button
							aria-label={t("common.close")}
							className="rounded-lg p-1.5 text-(--omp-muted) transition-colors hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text) focus-visible:outline-2 focus-visible:outline-(--omp-accent)"
							onClick={onClose}
							type="button"
						>
							<X size={15} />
						</button>
					</div>
				)}
				<div className={`min-h-0 flex-1 overflow-y-auto ${bodyClassName}`.trim()}>{shown.body}</div>
			</div>
		</div>,
		document.body,
	);
}
