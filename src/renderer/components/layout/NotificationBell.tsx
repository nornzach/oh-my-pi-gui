import { Bell, BellOff } from "lucide-react";
import {
	type CSSProperties,
	type RefObject,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import type { TaskNotice } from "../../../shared/scheduler-types";
import { useOverlayPresence } from "../../hooks/use-overlay-presence";
import { saveGuiPreference } from "../../lib/display-preferences";
import { cx, formatTimeAgo } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { type AppNotification, type AppNotificationTone, useNotificationsStore } from "../../stores/notifications";
import { useSchedulerStore } from "../../stores/scheduler";
import { useUiStore } from "../../stores/ui";
import { SwitchTrack } from "../common/SwitchTrack";

const PANEL_WIDTH = 360;
const VIEWPORT_EDGE = 12;

const TONE_DOT: Record<TaskNotice["tone"] | AppNotificationTone, string> = {
	done: "bg-(--omp-success)",
	review: "bg-(--omp-accent)",
	info: "bg-(--omp-accent)",
	warning: "bg-(--omp-warning)",
	failed: "bg-(--omp-error)",
	error: "bg-(--omp-error)",
};

type UnifiedNotice =
	| {
			source: "scheduler";
			id: string;
			createdAt: number;
			read: boolean;
			tone: TaskNotice["tone"];
			title: string;
			body?: string;
			notice: TaskNotice;
	  }
	| {
			source: "app";
			id: string;
			createdAt: number;
			read: boolean;
			tone: AppNotificationTone;
			title: string;
			body?: string;
			item: AppNotification;
	  };

/** Unread notices from scheduled task runs only (used by the sidebar Scheduled Tasks badge). */
export function useSchedulerUnreadNoticeCount(): number {
	return useSchedulerStore(state => state.notices.reduce((count, notice) => count + (notice.read ? 0 : 1), 0));
}

/** Unread notices across both scheduled task runs and app-wide events. */
export function useUnreadNoticeCount(): number {
	const schedulerUnread = useSchedulerUnreadNoticeCount();
	const appUnread = useNotificationsStore(state =>
		state.items.reduce((count, item) => count + (item.read ? 0 : 1), 0),
	);
	return schedulerUnread + appUnread;
}

/**
 * The title bar's notification list: scheduled runs that finished (as each
 * task's notify setting chooses), newest first. A red count marks the unread
 * ones; opening a notice lands on its run and marks it read.
 */
export interface NotificationBellProps {
	className?: string;
	iconSize?: number;
	/** Controlled open state when triggered externally (e.g. from the TitleBar overflow menu). */
	controlledOpen?: boolean;
	onControlledClose?: () => void;
	anchorRef?: RefObject<HTMLElement | null>;
	hideTrigger?: boolean;
}

export function NotificationBell({
	className,
	iconSize = 16,
	controlledOpen,
	onControlledClose,
	anchorRef,
	hideTrigger = false,
}: NotificationBellProps) {
	const t = useT();
	const notices = useSchedulerStore(state => state.notices);
	const appNotices = useNotificationsStore(state => state.items);
	const unread = useUnreadNoticeCount();
	const unifiedNotices = useMemo<UnifiedNotice[]>(() => {
		const merged: UnifiedNotice[] = [
			...notices.map(notice => ({
				source: "scheduler" as const,
				id: `sched:${notice.id}`,
				createdAt: notice.createdAt,
				read: notice.read,
				tone: notice.tone,
				title: notice.title,
				body: notice.body,
				notice,
			})),
			...appNotices.map(item => ({
				source: "app" as const,
				id: `app:${item.id}`,
				createdAt: item.createdAt,
				read: item.read,
				tone: item.tone,
				title: item.title,
				body: item.body,
				item,
			})),
		];
		return merged.sort((a, b) => b.createdAt - a.createdAt);
	}, [notices, appNotices]);
	const notifications = useUiStore(state => state.notifications);
	const notificationsWhenFocused = useUiStore(state => state.notificationsWhenFocused);
	const notificationBadges = useUiStore(state => state.notificationBadges);
	const setNotifications = useUiStore(state => state.setNotifications);
	const setNotificationsWhenFocused = useUiStore(state => state.setNotificationsWhenFocused);
	const setNotificationBadges = useUiStore(state => state.setNotificationBadges);
	const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
	const isControlled = controlledOpen !== undefined;
	const open = isControlled ? controlledOpen : uncontrolledOpen;
	const closePopover = useCallback(() => {
		if (isControlled) onControlledClose?.();
		else setUncontrolledOpen(false);
	}, [isControlled, onControlledClose]);
	const [style, setStyle] = useState<CSSProperties | null>(null);
	const { mounted, closing } = useOverlayPresence(open);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const panelRef = useRef<HTMLDivElement>(null);
	const effectiveAnchorRef = anchorRef ?? buttonRef;

	const place = useCallback(() => {
		const rect = effectiveAnchorRef.current?.getBoundingClientRect();
		const viewportWidth = Number.isFinite(window.innerWidth) && window.innerWidth > 0 ? window.innerWidth : 1024;
		const width = Math.min(PANEL_WIDTH, viewportWidth - VIEWPORT_EDGE * 2);
		const right = rect && Number.isFinite(rect.right) ? rect.right : viewportWidth - VIEWPORT_EDGE;
		const bottom = rect && Number.isFinite(rect.bottom) ? rect.bottom : 36;
		const left = Math.max(VIEWPORT_EDGE, Math.min(right - width, viewportWidth - width - VIEWPORT_EDGE));
		setStyle({ left, top: bottom + 6, width });
	}, [effectiveAnchorRef]);

	useLayoutEffect(() => {
		if (open) place();
	}, [open, place]);

	useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			const target = event.target as Node | null;
			if (effectiveAnchorRef.current?.contains(target) || panelRef.current?.contains(target)) return;
			closePopover();
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || event.key !== "Escape") return;
			// Claim it: the app-wide Escape handler would otherwise abort the running turn.
			event.preventDefault();
			closePopover();
		};
		window.addEventListener("resize", place);
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("resize", place);
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open, place, closePopover, effectiveAnchorRef]);

	const showUnreadBadge = notificationBadges && unread > 0;
	const label = showUnreadBadge ? t("notices.unread", { count: unread }) : t("notices.title");

	return (
		<>
			{!hideTrigger && (
				<button
					ref={buttonRef}
					type="button"
					aria-label={label}
					aria-expanded={open}
					aria-haspopup="dialog"
					title={label}
					data-notification-bell=""
					onClick={() => {
						place();
						if (isControlled) closePopover();
						else setUncontrolledOpen(value => !value);
					}}
					className={cx(className, "relative", open && "bg-[var(--omp-selected-bg)] text-[var(--omp-text)]")}
				>
					{notifications ? (
						<Bell aria-hidden="true" size={iconSize} />
					) : (
						<BellOff aria-hidden="true" size={iconSize} className="opacity-60" />
					)}
					{showUnreadBadge && (
						<span
							aria-hidden="true"
							data-notification-count=""
							className="absolute -top-0.5 -right-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-(--omp-error) px-0.5 text-omp-xxs leading-none font-semibold text-white tabular-nums"
						>
							{unread > 9 ? "9+" : unread}
						</span>
					)}
				</button>
			)}
			{mounted &&
				style &&
				createPortal(
					<div
						ref={panelRef}
						role="dialog"
						aria-label={t("notices.title")}
						aria-hidden={closing || undefined}
						inert={closing}
						style={style}
						className={cx(
							"fixed z-[80] flex max-h-[min(480px,70vh)] flex-col overflow-hidden rounded-2xl border border-[var(--omp-border)] bg-[var(--omp-bg-elevated)] shadow-[var(--omp-shadow-lg)]",
							closing ? "omp-scale-out pointer-events-none" : "omp-pop-in",
						)}
					>
						<div className="flex items-center justify-between gap-3 border-b border-[var(--omp-border-muted)] px-4 py-2.5">
							<span className="text-omp-md font-semibold text-[var(--omp-text)]">{t("notices.title")}</span>
							<div className="flex items-center gap-1.5">
								{appNotices.length > 0 && (
									<button
										type="button"
										onClick={() => useNotificationsStore.getState().clearAll()}
										className="omp-pressable rounded-md px-1.5 py-0.5 text-omp-xs text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
									>
										{t("notices.clear")}
									</button>
								)}
								<button
									type="button"
									disabled={unread === 0}
									onClick={() => {
										useSchedulerStore.getState().markAllNoticesRead();
										useNotificationsStore.getState().markAllRead();
									}}
									className="omp-pressable rounded-md px-1.5 py-0.5 text-omp-sm text-[var(--omp-link)] hover:bg-[var(--omp-selected-bg)] disabled:pointer-events-none disabled:text-[var(--omp-dim)]"
								>
									{t("notices.markAllRead")}
								</button>
							</div>
						</div>
						{unifiedNotices.length === 0 ? (
							<p className="px-4 py-6 text-center text-omp-sm text-[var(--omp-dim)]">{t("notices.empty")}</p>
						) : (
							<ul className="min-h-0 overflow-y-auto py-1">
								{unifiedNotices.map(entry => (
									<li key={entry.id}>
										<button
											type="button"
											data-notice={entry.read ? "read" : "unread"}
											onClick={() => {
												closePopover();
												if (entry.source === "scheduler") {
													useSchedulerStore.getState().openNotice(entry.notice);
												} else {
													useNotificationsStore.getState().openNotification(entry.item);
												}
											}}
											className="omp-pressable flex w-full items-start gap-2.5 px-4 py-2 text-left hover:bg-[var(--omp-selected-bg)]"
										>
											<span
												aria-hidden="true"
												className={cx("mt-1.5 size-2 shrink-0 rounded-full", TONE_DOT[entry.tone])}
											/>
											<span className="min-w-0 flex-1">
												<span
													className={cx(
														"block truncate text-omp-md",
														entry.read
															? "text-[var(--omp-text-secondary)]"
															: "font-semibold text-[var(--omp-text)]",
													)}
												>
													{entry.title}
												</span>
												{entry.body && (
													<span className="line-clamp-2 text-omp-sm text-[var(--omp-dim)]">
														{entry.body}
													</span>
												)}
												<span className="text-omp-xs text-[var(--omp-dim)]">
													{formatTimeAgo(new Date(entry.createdAt).toISOString())}
												</span>
											</span>
											{!entry.read && (
												<span
													role="img"
													aria-label={t("notices.unreadOne")}
													className="mt-2 size-1.5 shrink-0 rounded-full bg-(--omp-error)"
												/>
											)}
										</button>
									</li>
								))}
							</ul>
						)}
						<div className="space-y-0.5 border-t border-[var(--omp-border-muted)] px-2.5 py-2">
							<button
								type="button"
								role="switch"
								aria-checked={notifications}
								data-notices-toggle-desktop=""
								onClick={() =>
									void saveGuiPreference("notifications", !notifications, () =>
										setNotifications(!notifications),
									)
								}
								className="omp-pressable flex w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-omp-sm text-[var(--omp-text-secondary)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
							>
								<span className="min-w-0 truncate">{t("settings.gui.notifications")}</span>
								<SwitchTrack on={notifications} className="scale-90" />
							</button>
							<button
								type="button"
								role="switch"
								aria-checked={notificationsWhenFocused}
								disabled={!notifications}
								data-notices-toggle-focused=""
								onClick={() =>
									void saveGuiPreference("notificationsWhenFocused", !notificationsWhenFocused, () =>
										setNotificationsWhenFocused(!notificationsWhenFocused),
									)
								}
								className="omp-pressable flex w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-omp-sm text-[var(--omp-text-secondary)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)] disabled:pointer-events-none disabled:opacity-45"
							>
								<span className="min-w-0 truncate">{t("settings.gui.notificationsWhenFocused")}</span>
								<SwitchTrack on={notificationsWhenFocused} className="scale-90" />
							</button>
							<button
								type="button"
								role="switch"
								aria-checked={notificationBadges}
								data-notices-toggle-badges=""
								onClick={() =>
									void saveGuiPreference("notificationBadges", !notificationBadges, () =>
										setNotificationBadges(!notificationBadges),
									)
								}
								className="omp-pressable flex w-full items-center justify-between gap-3 rounded-lg px-2 py-1.5 text-left text-omp-sm text-[var(--omp-text-secondary)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
							>
								<span className="min-w-0 truncate">{t("settings.gui.notificationBadges")}</span>
								<SwitchTrack on={notificationBadges} className="scale-90" />
							</button>
						</div>
					</div>,
					document.body,
				)}
		</>
	);
}
