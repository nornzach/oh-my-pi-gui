import { X } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import {
	DIALOG_FOCUSABLE,
	handOffRestoreTarget,
	isTopmostDialog,
	registerDialogLayer,
	trapDialogTab,
} from "../common/dialog-layer";

const NARROW_VIEWPORT = "(max-width: 1023px)";

function useNarrowViewport(): boolean {
	const [narrow, setNarrow] = useState(
		() =>
			typeof window !== "undefined" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia(NARROW_VIEWPORT).matches,
	);
	useEffect(() => {
		if (typeof window.matchMedia !== "function") return;
		const query = window.matchMedia(NARROW_VIEWPORT);
		const update = () => setNarrow(query.matches);
		update();
		query.addEventListener("change", update);
		return () => query.removeEventListener("change", update);
	}, []);
	return narrow;
}

export function BotSidePanel({
	title,
	onClose,
	returnFocusRef,
	children,
}: {
	title: string;
	onClose: () => void;
	returnFocusRef?: RefObject<HTMLElement | null>;
	children: ReactNode;
}) {
	const t = useT();
	const titleId = useId();
	const panelRef = useRef<HTMLElement>(null);
	const narrow = useNarrowViewport();
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		if (!narrow) return;
		const panel = panelRef.current;
		const unregisterLayer = registerDialogLayer(panel);
		const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		const externalFocus = returnFocusRef?.current ?? (active && !panel?.contains(active) ? active : null);
		const restoreTarget = handOffRestoreTarget(panel, externalFocus);
		const first = panel?.querySelector<HTMLElement>(DIALOG_FOCUSABLE);
		(first ?? panel)?.focus({ preventScroll: true });

		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || !isTopmostDialog(panel)) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopImmediatePropagation();
				event.stopPropagation();
				onCloseRef.current();
				return;
			}
			trapDialogTab(event, panel);
		};
		// A modal opened from inside the drawer owns focus until it closes.
		const onFocusIn = (event: FocusEvent) => {
			if (!isTopmostDialog(panel)) return;
			const target = event.target;
			if (target instanceof Node && !panel?.contains(target)) (first ?? panel)?.focus({ preventScroll: true });
		};
		document.addEventListener("keydown", onKeyDown, true);
		document.addEventListener("focusin", onFocusIn, true);
		return () => {
			document.removeEventListener("keydown", onKeyDown, true);
			document.removeEventListener("focusin", onFocusIn, true);
			const wasTopmost = isTopmostDialog(panel);
			unregisterLayer();
			if (wasTopmost) restoreTarget?.focus({ preventScroll: true });
		};
	}, [narrow, returnFocusRef]);

	const header = (
		<header className="flex h-12 shrink-0 items-center gap-2 border-b border-(--omp-border-muted) px-4">
			<h2 className="min-w-0 flex-1 truncate text-omp-sm font-semibold" id={titleId}>
				{title}
			</h2>
			<button
				aria-label={t("common.close")}
				className="flex size-7 shrink-0 items-center justify-center rounded-lg text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
				onClick={onClose}
				type="button"
			>
				<X size={14} />
			</button>
		</header>
	);

	return (
		<>
			{narrow ? (
				<div
					className="fixed inset-0 z-[110] bg-(--omp-overlay-bg)"
					data-bot-drawer-backdrop=""
					onMouseDown={event => {
						if (event.target === event.currentTarget) onClose();
					}}
					role="presentation"
				/>
			) : null}
			<aside
				aria-labelledby={narrow ? titleId : undefined}
				aria-modal={narrow ? true : undefined}
				className={`no-drag flex flex-col border-l border-(--omp-border-muted) bg-(--omp-sidebar-bg) pb-[env(safe-area-inset-bottom)] ${
					narrow
						? "fixed inset-y-0 right-0 z-[111] h-full w-[min(380px,calc(100vw-1rem))] max-w-[calc(100vw-1rem)] shadow-(--omp-shadow-lg)"
						: "relative z-10 w-[380px] max-w-[45%] shrink-0"
				}`}
				ref={panelRef}
				role={narrow ? "dialog" : undefined}
				tabIndex={narrow ? -1 : undefined}
			>
				{header}
				{children}
			</aside>
		</>
	);
}
