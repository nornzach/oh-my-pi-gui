import { Plus, Trash2, X } from "lucide-react";
import { type RefObject, useEffect, useRef } from "react";
import type { BotProfile } from "../../../shared/bot-protocol";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { isTopmostDialog, registerDialogLayer } from "../common/dialog-layer";
import { BotStateLabel } from "./BotFeedback";

export function BotPicker({
	open,
	onClose,
	onCreate,
	onDelete,
	triggerRef,
}: {
	open: boolean;
	onClose: () => void;
	onCreate: () => void;
	onDelete: (bot: BotProfile) => void;
	triggerRef: RefObject<HTMLButtonElement | null>;
}) {
	const t = useT();
	const bots = useBotHostStore(state => state.bots);
	const activeBotId = useBotHostStore(state => state.activeBotId);
	const setActiveBotId = useBotHostStore(state => state.setActiveBotId);
	const computers = useBotHostStore(state => state.computers);
	const panelRef = useRef<HTMLDivElement>(null);
	const onCloseRef = useRef(onClose);
	onCloseRef.current = onClose;

	useEffect(() => {
		if (!open) return;
		const panel = panelRef.current;
		const unregisterLayer = registerDialogLayer(panel);
		const restoreTarget =
			(document.activeElement instanceof HTMLElement ? document.activeElement : null) ?? triggerRef.current;
		const firstItem = panel?.querySelector<HTMLElement>("[data-bot-picker-item]");
		(firstItem ?? panel)?.focus({ preventScroll: true });

		const onPointerDown = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Node)) return;
			if (panel?.contains(target) || triggerRef.current?.contains(target)) return;
			onCloseRef.current();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || !isTopmostDialog(panel)) return;
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopImmediatePropagation();
			event.stopPropagation();
			onCloseRef.current();
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown, true);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown, true);
			unregisterLayer();
			if (restoreTarget?.isConnected) restoreTarget.focus({ preventScroll: true });
		};
	}, [open, triggerRef]);

	if (!open) return null;

	return (
		<div
			aria-label={t("bots.title")}
			className="absolute top-14 left-[68px] z-30 max-h-[calc(100dvh-5rem)] w-64 max-w-[calc(100vw-5rem)] overflow-y-auto rounded-2xl border border-(--omp-border-muted) bg-(--omp-bg-elevated) p-2 shadow-(--omp-shadow-lg)"
			data-bot-picker=""
			ref={panelRef}
			role="dialog"
			tabIndex={-1}
		>
			<div className="flex items-center justify-between px-2 py-1.5">
				<span className="text-omp-xs font-medium text-(--omp-muted)">{t("bots.title")}</span>
				<button
					aria-label={t("common.close")}
					className="rounded p-1 text-(--omp-muted) hover:text-(--omp-text)"
					onClick={onClose}
					type="button"
				>
					<X size={13} />
				</button>
			</div>
			<div className="space-y-1">
				{bots.map(bot => {
					const state = computers[bot.id]?.state ?? bot.status;
					const readyWithoutComputer = !computers[bot.id] && bot.status === "ready";
					const tone =
						state === "running" || readyWithoutComputer
							? "bg-(--omp-success)"
							: state === "error"
								? "bg-(--omp-error)"
								: "bg-(--omp-border-strong)";
					return (
						<div
							className={`group flex items-center gap-2 rounded-xl px-2 py-2 ${bot.id === activeBotId ? "bg-(--omp-selected-bg)" : "hover:bg-(--omp-selected-bg)"}`}
							key={bot.id}
						>
							<button
								className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
								data-bot-picker-item=""
								onClick={() => {
									setActiveBotId(bot.id);
									onClose();
								}}
								type="button"
							>
								<span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-(--omp-accent-dim) text-omp-xs font-semibold text-(--omp-accent)">
									{bot.avatar}
								</span>
								<span className="min-w-0 flex-1">
									<span className="block truncate text-omp-sm font-medium">{bot.name}</span>
									<span className="mt-0.5 flex items-center gap-1.5 text-omp-xxs text-(--omp-muted)">
										<span className={`size-1.5 rounded-full ${tone}`} />
										<BotStateLabel state={state} />
									</span>
								</span>
							</button>
							<button
								aria-label={t("bots.deleteNamed", { name: bot.name })}
								className="shrink-0 rounded p-1 text-(--omp-dim) opacity-100 transition-opacity hover:text-(--omp-error) focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100"
								onClick={() => onDelete(bot)}
								type="button"
							>
								<Trash2 size={12} />
							</button>
						</div>
					);
				})}
			</div>
			<button
				className="mt-2 flex w-full items-center gap-2 rounded-xl border border-dashed border-(--omp-border) px-3 py-2 text-omp-sm text-(--omp-muted) transition-colors hover:border-(--omp-accent) hover:text-(--omp-text)"
				onClick={() => {
					onClose();
					onCreate();
				}}
				type="button"
			>
				<Plus size={14} />
				{t("bots.createTitle")}
			</button>
		</div>
	);
}
