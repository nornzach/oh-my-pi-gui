import { Bookmark } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { cx, formatShortClock } from "../../lib/format";
import { useT } from "../../lib/i18n";
import type { ConversationAnchor } from "./chat-stream-utils";

interface ConversationNavigatorProps {
	activeIndex: number;
	anchors: readonly ConversationAnchor[];
	onNavigate: (rowIndex: number) => void;
}

export function ConversationNavigator({ activeIndex, anchors, onNavigate }: ConversationNavigatorProps) {
	const t = useT();
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);
	const [bookmarkedOnly, setBookmarkedOnly] = useState(false);
	const buttonsRef = useRef<Array<HTMLButtonElement | null>>([]);
	const bookmarkCount = anchors.reduce((count, item) => count + (item.label ? 1 : 0), 0);
	useEffect(() => {
		if (bookmarkCount === 0 && bookmarkedOnly) setBookmarkedOnly(false);
	}, [bookmarkCount, bookmarkedOnly]);
	const visibleAnchors = bookmarkedOnly && bookmarkCount > 0 ? anchors.filter(item => Boolean(item.label)) : anchors;

	// A map earns its place once there is somewhere to jump to and back from (or once bookmarked).
	if (anchors.length < 3 && bookmarkCount === 0) return null;

	const density = visibleAnchors.length > 64 ? "is-compact" : visibleAnchors.length > 32 ? "is-dense" : undefined;
	const activeRow = anchors[activeIndex]?.rowIndex;
	const hasActiveVisible = visibleAnchors.some((anchor, idx) =>
		activeRow !== undefined ? anchor.rowIndex === activeRow : idx === activeIndex,
	);
	const focusMarker = (index: number) => {
		const bounded = Math.max(0, Math.min(index, visibleAnchors.length - 1));
		buttonsRef.current[bounded]?.focus();
		setPreviewIndex(bounded);
	};

	return (
		<nav className="omp-conversation-nav" aria-label={t("chat.navigator.label")}>
			{bookmarkCount > 0 && (
				<button
					type="button"
					data-bookmark-filter=""
					aria-pressed={bookmarkedOnly}
					title={t("chat.bookmark.filterTitle", { count: bookmarkCount })}
					aria-label={t("chat.bookmark.filterTitle", { count: bookmarkCount })}
					onClick={() => {
						setBookmarkedOnly(prev => !prev);
						setPreviewIndex(null);
					}}
					className={cx(
						"omp-pressable pointer-events-auto mb-1.5 flex size-5 items-center justify-center rounded-full border transition-colors",
						bookmarkedOnly
							? "border-(--omp-warning) bg-(--omp-warning)/20 text-(--omp-warning)"
							: "border-(--omp-border-muted) bg-(--omp-bg-elevated) text-(--omp-muted) hover:text-(--omp-warning)",
					)}
				>
					<Bookmark size={10} className={bookmarkedOnly ? "fill-current" : undefined} />
				</button>
			)}
			<div className={cx("omp-conversation-nav-stack", density)}>
				{visibleAnchors.map((anchor, index) => {
					const preview = anchor.preview || t("chat.navigator.imagePrompt");
					const clock = previewIndex === index ? formatShortClock(anchor.timestamp) : "";
					const isCurrent = activeRow !== undefined ? anchor.rowIndex === activeRow : index === activeIndex;
					const bookmarked = Boolean(anchor.label);
					return (
						<div key={anchor.key} className="omp-conversation-nav-slot">
							<button
								ref={element => {
									buttonsRef.current[index] = element;
								}}
								type="button"
								data-bookmarked={bookmarked || undefined}
								aria-current={isCurrent ? "location" : undefined}
								aria-label={t("chat.navigator.jumpTo", {
									current: index + 1,
									total: visibleAnchors.length,
									preview: anchor.label ? `[${anchor.label}] ${preview}` : preview,
								})}
								tabIndex={isCurrent || (!hasActiveVisible && index === 0) ? 0 : -1}
								className={cx("omp-conversation-nav-marker", isCurrent && "is-active")}
								onBlur={() => setPreviewIndex(current => (current === index ? null : current))}
								onClick={() => onNavigate(anchor.rowIndex)}
								onFocus={() => setPreviewIndex(index)}
								onMouseEnter={() => setPreviewIndex(index)}
								onMouseLeave={() => setPreviewIndex(current => (current === index ? null : current))}
								onKeyDown={event => {
									if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
										event.preventDefault();
										focusMarker(index - 1);
									} else if (event.key === "ArrowDown" || event.key === "ArrowRight") {
										event.preventDefault();
										focusMarker(index + 1);
									} else if (event.key === "Home") {
										event.preventDefault();
										focusMarker(0);
									} else if (event.key === "End") {
										event.preventDefault();
										focusMarker(visibleAnchors.length - 1);
									}
								}}
							/>
							{previewIndex === index ? (
								<div role="tooltip" className="omp-conversation-nav-preview">
									<div className="omp-conversation-nav-preview-kicker">
										<span>
											{t("chat.navigator.turn", { current: index + 1, total: visibleAnchors.length })}
										</span>
										{clock ? <time>{clock}</time> : null}
									</div>
									{anchor.label ? (
										<div className="mb-1 inline-flex items-center gap-1 rounded bg-(--omp-warning)/15 px-1.5 py-0.5 text-omp-xxs font-semibold text-(--omp-warning)">
											<Bookmark size={9} className="fill-current" />
											<span>{anchor.label}</span>
										</div>
									) : null}
									<p>{preview}</p>
									{anchor.replyPreview ? (
										<p className="mt-1 line-clamp-1 text-omp-xxs text-(--omp-muted)">
											↳ {anchor.replyPreview}
										</p>
									) : null}
									<span className="omp-conversation-nav-preview-hint">{t("chat.navigator.hint")}</span>
								</div>
							) : null}
						</div>
					);
				})}
			</div>
		</nav>
	);
}
