import { AlertTriangle, Check, ChevronDown, ChevronUp, Clock3, RotateCcw, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { cx } from "../../lib/format";

export type BotChatCardTone = "neutral" | "accent" | "warning" | "error" | "success";
export type BotChatCardSettledOutcome = "approved" | "rejected" | "expired" | "reverted" | "failed";

export interface BotChatCardSettledSpec {
	outcome: BotChatCardSettledOutcome;
	/** Short human outcome label, e.g. "Approved", "Declined", "Saved to Vault". */
	outcomeLabel: string;
	/** Optional expandable detail rendered when the user clicks the compact settled pill. */
	detail?: ReactNode;
	/** Optional trailing inline action (e.g. Undo on auto-applied receipts). */
	trailing?: ReactNode;
}

export interface BotChatCardProps {
	title: string;
	icon?: ReactNode;
	tone?: BotChatCardTone;
	/** Optional small pills displayed inline with the title (e.g. source bot, risk, countdown). */
	badges?: ReactNode;
	/** Optional muted timestamp shown at the top-right edge. */
	timestamp?: ReactNode;
	/** Main body content aligned with the title text column. */
	children?: ReactNode;
	/** Footer actions aligned cleanly via BotCardActions. */
	actions?: ReactNode;
	/** When set, collapses the card into a sleek single-line inline summary pill with click-to-expand detail. */
	settled?: BotChatCardSettledSpec | null;
	/** Tighter top corner when attached immediately beneath a bot message bubble. */
	attached?: boolean;
	className?: string;
	/** Optional data-* / ARIA attributes forwarded onto the root container. */
	role?: string;
	ariaLabel?: string;
	dataAttrs?: Record<string, string | undefined>;
}

function settledOutcomeVisual(outcome: BotChatCardSettledOutcome): {
	Icon: typeof Check;
	iconClass: string;
} {
	switch (outcome) {
		case "approved":
			return { Icon: Check, iconClass: "text-(--omp-success)" };
		case "failed":
			return { Icon: AlertTriangle, iconClass: "text-(--omp-error)" };
		case "expired":
			return { Icon: Clock3, iconClass: "text-(--omp-muted)" };
		case "reverted":
			return { Icon: RotateCcw, iconClass: "text-(--omp-muted)" };
		case "rejected":
			return { Icon: X, iconClass: "text-(--omp-muted)" };
	}
}

function toneBorderClass(tone: BotChatCardTone): string {
	switch (tone) {
		case "accent":
			return "border-(--omp-accent)/30";
		case "warning":
			return "border-(--omp-warning)/30";
		case "error":
			return "border-(--omp-error)/35";
		case "success":
			return "border-(--omp-success)/30";
		case "neutral":
			return "border-(--omp-border-muted)";
	}
}

/**
 * Unified interactive chat card grammar (inspired by OpenBot UiBlockCard):
 * - Pending cards use a clean 20px mark column + content column with restrained neutral surfaces
 *   and accent/warning color reserved strictly for the mark icon and compact pills.
 * - Settled cards automatically collapse into a single-line summary pill with zero disabled buttons
 *   and optional click-to-expand details.
 */
export function BotChatCard({
	title,
	icon,
	tone = "neutral",
	badges,
	timestamp,
	children,
	actions,
	settled,
	attached = false,
	className,
	role = "region",
	ariaLabel,
	dataAttrs,
}: BotChatCardProps) {
	const [detailOpen, setDetailOpen] = useState(false);

	if (settled) {
		const { Icon, iconClass } = settledOutcomeVisual(settled.outcome);
		const hasDetail = Boolean(settled.detail);
		return (
			<div
				role={role}
				aria-label={ariaLabel ?? title}
				data-bot-card-settled-state={settled.outcome}
				{...dataAttrs}
				className={cx("flex max-w-[440px] flex-col items-start gap-1.5", className)}
			>
				<div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-(--omp-border-muted)/75 bg-(--omp-surface-subtle)/80 px-2.5 py-1 text-omp-xxs">
					{hasDetail ? (
						<button
							type="button"
							aria-expanded={detailOpen}
							data-bot-card-settled-toggle=""
							onClick={() => setDetailOpen(prev => !prev)}
							className="inline-flex min-w-0 items-center gap-1.5 text-left transition-colors hover:text-(--omp-text)"
						>
							<Icon size={12} className={cx("shrink-0", iconClass)} />
							<span className="truncate text-(--omp-muted)">{title}</span>
							<span aria-hidden="true" className="text-(--omp-dim)">
								·
							</span>
							<span className="shrink-0 font-medium text-(--omp-text-secondary)">{settled.outcomeLabel}</span>
							{detailOpen ? (
								<ChevronUp size={11} className="shrink-0 text-(--omp-dim)" />
							) : (
								<ChevronDown size={11} className="shrink-0 text-(--omp-dim)" />
							)}
						</button>
					) : (
						<span className="inline-flex min-w-0 items-center gap-1.5">
							<Icon size={12} className={cx("shrink-0", iconClass)} />
							<span className="truncate text-(--omp-muted)">{title}</span>
							<span aria-hidden="true" className="text-(--omp-dim)">
								·
							</span>
							<span className="shrink-0 font-medium text-(--omp-text-secondary)">{settled.outcomeLabel}</span>
						</span>
					)}
					{timestamp && <span className="shrink-0 tabular-nums text-(--omp-dim)">{timestamp}</span>}
					{settled.trailing}
				</div>
				{hasDetail && detailOpen && (
					<div
						data-bot-card-settled-detail=""
						className="w-full rounded-xl border border-(--omp-border-muted)/70 bg-(--omp-surface-subtle)/60 px-3 py-2 text-omp-xs text-(--omp-text-secondary)"
					>
						{settled.detail}
					</div>
				)}
			</div>
		);
	}

	return (
		<div
			role={role}
			aria-label={ariaLabel ?? title}
			{...dataAttrs}
			className={cx(
				"omp-bot-card omp-msg-enter @container w-full max-w-[440px] px-3.5 py-3 text-omp-xs shadow-none",
				toneBorderClass(tone),
				attached && "rounded-tl-md",
				className,
			)}
		>
			<div className="grid grid-cols-[20px_minmax(0,1fr)] gap-x-2">
				<div className="flex items-start justify-center pt-0.5">{icon}</div>
				<div className="min-w-0 space-y-2">
					<div className="flex items-start justify-between gap-2">
						<div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
							<span className="break-words text-omp-sm font-semibold text-(--omp-text)">{title}</span>
							{badges}
						</div>
						{timestamp && <div className="shrink-0 text-omp-xxs tabular-nums text-(--omp-dim)">{timestamp}</div>}
					</div>
					{children}
					{actions}
				</div>
			</div>
		</div>
	);
}

/**
 * Responsive action bar for BotChatCard: stays single-row right-aligned on regular widths
 * and stacks cleanly full-width on narrow containers (`< 300px`) without awkward 2-line button wrap.
 */
export function BotCardActions({ children, className }: { children: ReactNode; className?: string }) {
	return (
		<div
			className={cx(
				"omp-bot-card-actions flex flex-col-reverse items-stretch gap-1.5 pt-0.5 @[300px]:flex-row @[300px]:flex-wrap @[300px]:items-center @[300px]:justify-end",
				className,
			)}
		>
			{children}
		</div>
	);
}
