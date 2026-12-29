import {
	ArrowUpCircle,
	Check,
	Download,
	MoreHorizontal,
	Pencil,
	Plus,
	RefreshCw,
	Settings2,
	Trash2,
	Unplug,
	Users,
	X,
} from "lucide-react";
import { type CSSProperties, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { isTopmostFloatingLayer, registerFloatingLayer } from "../common/dialog-layer";
import { botErrorMessage } from "./BotFeedback";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotHostActionMenuProps {
	hostKey: string;
	hostKind: "local" | "local-docker" | "remote";
	isActive: boolean;
	isReady: boolean;
	currentName: string;
	currentDescription: string;
	needsUpgrade?: boolean;
	upgrading?: boolean;
	/** True when any remote host currently has an in-flight upgrade so other rows stay cleanly disabled. */
	upgradeBusy?: boolean;
	canUpgrade?: boolean;
	canSyncModels?: boolean;
	syncingModels?: boolean;
	canSyncLocalBots?: boolean;
	hasBots?: boolean;
	onSaveMeta?: (patch: { name: string; description: string }) => Promise<void> | void;
	onNewBot?: () => void;
	onNewGroup?: () => void;
	onRefresh?: () => void;
	onUpgrade?: () => void;
	onSyncModels?: () => void;
	onSyncLocalBots?: () => void;
	onEditSsh?: () => void;
	onDisconnect?: () => void;
	onRemove?: () => void;
}

/**
 * Compact popover menu anchored next to each Machine header in the multi-host sidebar tree.
 * Houses per-host actions (rename/description, upgrade, sync models, sync local bots,
 * SSH config, refresh, disconnect/remove) right where the machine lives.
 */
export function BotHostActionMenu({
	hostKey,
	hostKind,
	isActive,
	isReady,
	currentName,
	currentDescription,
	needsUpgrade = false,
	upgrading = false,
	upgradeBusy = false,
	canUpgrade = false,
	canSyncModels = false,
	syncingModels = false,
	canSyncLocalBots = false,
	hasBots = false,
	onSaveMeta,
	onNewBot,
	onNewGroup,
	onRefresh,
	onUpgrade,
	onSyncModels,
	onSyncLocalBots,
	onEditSsh,
	onDisconnect,
	onRemove,
}: BotHostActionMenuProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const [open, setOpen] = useState(false);
	const [editingMeta, setEditingMeta] = useState(false);
	const [confirmRemove, setConfirmRemove] = useState(false);
	const [draftName, setDraftName] = useState(currentName);
	const [draftDesc, setDraftDesc] = useState(currentDescription);
	const [savingMeta, setSavingMeta] = useState(false);
	const [metaError, setMetaError] = useState<string | null>(null);
	const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);
	const wrapRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popoverRef = useRef<HTMLDivElement>(null);

	const close = useCallback(() => {
		setOpen(false);
		setEditingMeta(false);
		setConfirmRemove(false);
		setMetaError(null);
	}, []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset popover state cleanly if the recycled hostKey changes
	useEffect(() => {
		close();
	}, [hostKey, close]);

	useEffect(() => {
		if (!workspaceActive) close();
	}, [workspaceActive, close]);

	const updatePopoverPosition = useCallback(() => {
		const trigger = triggerRef.current;
		if (!trigger || typeof window === "undefined") return;
		const rect = trigger.getBoundingClientRect();
		if (rect.width === 0 && rect.height === 0) {
			setPopoverStyle(null);
			return;
		}
		if (rect.bottom < 0 || rect.top > window.innerHeight) {
			close();
			return;
		}
		const menuWidth = 224;
		const measuredHeight = popoverRef.current?.getBoundingClientRect().height ?? 0;
		const approxHeight = measuredHeight > 0 ? measuredHeight : editingMeta ? 204 : 330;
		const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
		const availableBelow = Math.max(80, window.innerHeight - rect.bottom - 12);
		const availableAbove = Math.max(80, rect.top - 12);
		const openUpward = availableBelow < approxHeight && availableAbove > availableBelow;
		const maxHeight = Math.max(120, Math.floor(openUpward ? availableAbove : availableBelow));
		setPopoverStyle(
			openUpward
				? { position: "fixed", left, bottom: Math.max(8, window.innerHeight - rect.top + 4), maxHeight }
				: { position: "fixed", left, top: Math.min(window.innerHeight - 16, rect.bottom + 4), maxHeight },
		);
	}, [close, editingMeta]);

	useLayoutEffect(() => {
		if (!open) {
			setPopoverStyle(null);
			return;
		}
		updatePopoverPosition();
	}, [open, updatePopoverPosition]);

	useEffect(() => {
		if (!open) return;
		const unregisterLayer = registerFloatingLayer(popoverRef.current, triggerRef.current, close);
		const onMouseDown = (event: MouseEvent) => {
			if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
				close();
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !isImeKeyEvent(event)) {
				if (popoverRef.current && !isTopmostFloatingLayer(popoverRef.current)) return;
				event.preventDefault();
				event.stopImmediatePropagation();
				event.stopPropagation();
				close();
				triggerRef.current?.focus();
			}
		};
		const onScrollOrResize = (event: Event) => {
			// Ignore scroll events inside the popover itself.
			if (event.type === "scroll" && popoverRef.current?.contains(event.target as Node)) {
				return;
			}
			updatePopoverPosition();
		};
		document.addEventListener("mousedown", onMouseDown);
		document.addEventListener("keydown", onKeyDown, true);
		window.addEventListener("scroll", onScrollOrResize, true);
		window.addEventListener("resize", onScrollOrResize);
		return () => {
			unregisterLayer();
			document.removeEventListener("mousedown", onMouseDown);
			document.removeEventListener("keydown", onKeyDown, true);
			window.removeEventListener("scroll", onScrollOrResize, true);
			window.removeEventListener("resize", onScrollOrResize);
		};
	}, [open, close, updatePopoverPosition]);

	const openEditor = () => {
		setDraftName(currentName);
		setDraftDesc(currentDescription);
		setMetaError(null);
		setConfirmRemove(false);
		setEditingMeta(true);
	};

	const canSubmitMeta = !savingMeta && (hostKind !== "remote" || draftName.trim().length > 0);

	const submitMeta = async () => {
		if (!onSaveMeta || !canSubmitMeta) return;
		setSavingMeta(true);
		setMetaError(null);
		try {
			await onSaveMeta({ name: draftName.trim(), description: draftDesc.trim() });
			close();
		} catch (err) {
			setMetaError(botErrorMessage(err));
		} finally {
			setSavingMeta(false);
		}
	};

	return (
		<div ref={wrapRef} className="relative shrink-0" data-host-menu-wrap={hostKey}>
			<button
				ref={triggerRef}
				type="button"
				data-host-menu-trigger={hostKey}
				aria-label={t("bots.hostTree.hostActions")}
				title={t("bots.hostTree.hostActions")}
				aria-expanded={open}
				onClick={event => {
					event.stopPropagation();
					setOpen(prev => {
						if (prev) {
							setEditingMeta(false);
							setConfirmRemove(false);
							setMetaError(null);
						}
						return !prev;
					});
				}}
				className={cx(
					"flex size-5 items-center justify-center rounded-md text-(--omp-dim) transition-opacity hover:bg-(--omp-bg-elevated) hover:text-(--omp-text)",
					open ? "opacity-100" : "opacity-55 group-hover/host:opacity-100 focus-visible:opacity-100",
				)}
			>
				<MoreHorizontal size={13} />
			</button>

			{open && (
				<div
					ref={popoverRef}
					role="menu"
					data-host-menu-popover={hostKey}
					onClick={event => event.stopPropagation()}
					style={popoverStyle ?? undefined}
					className={cx(
						"z-50 max-h-[calc(100vh-16px)] w-56 overflow-y-auto rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated) p-1.5 shadow-lg",
						!popoverStyle && "absolute top-6 right-0",
					)}
				>
					{editingMeta ? (
						<form
							className="flex flex-col gap-2 p-1"
							onSubmit={event => {
								event.preventDefault();
								void submitMeta();
							}}
						>
							<div className="text-omp-xxs font-semibold text-(--omp-text)">{t("bots.hostTree.editMeta")}</div>
							<input
								type="text"
								autoFocus
								value={draftName}
								maxLength={120}
								placeholder={t("bots.hostTree.namePlaceholder")}
								aria-label={t("bots.hostTree.nameLabel")}
								onChange={event => setDraftName(event.target.value)}
								className="h-7 w-full rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
							/>
							<input
								type="text"
								value={draftDesc}
								maxLength={240}
								placeholder={t("bots.hostTree.descPlaceholder")}
								aria-label={t("bots.hostTree.descLabel")}
								onChange={event => setDraftDesc(event.target.value)}
								className="h-7 w-full rounded-md border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xxs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
							/>
							{metaError && (
								<div
									role="alert"
									className="rounded-md bg-(--omp-error-dim) px-2 py-1 text-omp-xxs text-(--omp-error)"
								>
									{metaError}
								</div>
							)}
							<div className="flex items-center justify-end gap-1">
								<button
									type="button"
									onClick={() => {
										setEditingMeta(false);
										setMetaError(null);
									}}
									className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-omp-xxs text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									<X size={11} />
									{t("common.cancel")}
								</button>
								<button
									type="submit"
									disabled={!canSubmitMeta}
									className="inline-flex items-center gap-1 rounded-md bg-(--omp-accent) px-2 py-1 text-omp-xxs font-medium text-(--omp-bg-primary) hover:opacity-90 disabled:opacity-50"
								>
									<Check size={11} />
									{t("common.save")}
								</button>
							</div>
						</form>
					) : confirmRemove ? (
						<div className="flex flex-col gap-2 p-1.5 text-omp-xxs">
							<div className="text-(--omp-text-secondary)">
								{t("bots.hostTree.confirmRemove", { name: currentName })}
							</div>
							<div className="flex items-center justify-end gap-1">
								<button
									type="button"
									onClick={() => setConfirmRemove(false)}
									className="rounded-md px-2 py-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									{t("common.cancel")}
								</button>
								<button
									type="button"
									onClick={() => {
										close();
										onRemove?.();
									}}
									className="rounded-md bg-(--omp-btn-danger-bg) px-2 py-1 font-medium text-(--omp-btn-danger-text)"
								>
									{t("common.delete")}
								</button>
							</div>
						</div>
					) : (
						<div className="flex flex-col gap-0.5 text-omp-xs">
							{onSaveMeta && hostKind !== "local-docker" && (
								<button
									type="button"
									role="menuitem"
									onClick={openEditor}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									<Pencil size={12} className="shrink-0 text-(--omp-muted)" />
									<span className="truncate">{t("bots.hostTree.editMeta")}</span>
								</button>
							)}
							{isActive && isReady && onNewBot && (
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										close();
										onNewBot();
									}}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									<Plus size={12} className="shrink-0 text-(--omp-muted)" />
									<span className="truncate">{t("bots.newBotShort")}</span>
								</button>
							)}
							{isActive && isReady && hasBots && onNewGroup && (
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										close();
										onNewGroup();
									}}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									<Users size={12} className="shrink-0 text-(--omp-muted)" />
									<span className="truncate">{t("bots.newGroupShort")}</span>
								</button>
							)}
							{hostKind === "remote" && canUpgrade && onUpgrade && (
								<button
									type="button"
									role="menuitem"
									disabled={upgrading || upgradeBusy}
									onClick={() => {
										close();
										onUpgrade();
									}}
									className={cx(
										"flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-(--omp-selected-bg) disabled:opacity-50",
										needsUpgrade
											? "font-medium text-(--omp-warning)"
											: "text-(--omp-text-secondary) hover:text-(--omp-text)",
									)}
								>
									<ArrowUpCircle size={12} className="shrink-0" />
									<span className="truncate">
										{upgrading
											? t("bots.hostUpgrade.upgrading")
											: needsUpgrade
												? t("bots.hostUpgrade.action")
												: t("bots.hostUpgrade.reinstall")}
									</span>
								</button>
							)}
							{hostKind === "remote" && isActive && canSyncModels && onSyncModels && (
								<button
									type="button"
									role="menuitem"
									disabled={syncingModels}
									onClick={() => {
										close();
										onSyncModels();
									}}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-50"
								>
									<RefreshCw
										size={12}
										className={cx("shrink-0 text-(--omp-muted)", syncingModels && "animate-spin")}
									/>
									<span className="truncate">
										{syncingModels ? t("bots.modelSync.syncing") : t("bots.modelSync.action")}
									</span>
								</button>
							)}
							{hostKind === "remote" && isActive && canSyncLocalBots && onSyncLocalBots && (
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										close();
										onSyncLocalBots();
									}}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									<Download size={12} className="shrink-0 text-(--omp-muted)" />
									<span className="truncate">{t("bots.migration.button")}</span>
								</button>
							)}
							{hostKind === "remote" && onEditSsh && (
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										close();
										onEditSsh();
									}}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									<Settings2 size={12} className="shrink-0 text-(--omp-muted)" />
									<span className="truncate">{t("bots.hostSwitcher.editSsh")}</span>
								</button>
							)}
							{onRefresh && (
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										close();
										onRefresh();
									}}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									<RefreshCw size={12} className="shrink-0 text-(--omp-muted)" />
									<span className="truncate">{t("bots.hostTree.refreshHost")}</span>
								</button>
							)}
							{hostKind !== "local" && isActive && onDisconnect && (
								<button
									type="button"
									role="menuitem"
									onClick={() => {
										close();
										onDisconnect();
									}}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-text-secondary) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
								>
									<Unplug size={12} className="shrink-0 text-(--omp-muted)" />
									<span className="truncate">{t("bots.disconnect")}</span>
								</button>
							)}
							{hostKind === "remote" && onRemove && (
								<button
									type="button"
									role="menuitem"
									onClick={() => setConfirmRemove(true)}
									className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-(--omp-error) hover:bg-(--omp-error-dim)"
								>
									<Trash2 size={12} className="shrink-0" />
									<span className="truncate">{t("common.delete")}</span>
								</button>
							)}
						</div>
					)}
				</div>
			)}
		</div>
	);
}
