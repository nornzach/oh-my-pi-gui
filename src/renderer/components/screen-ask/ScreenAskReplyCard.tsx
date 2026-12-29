import { ArrowUpRight, Sparkles, X } from "lucide-react";
import { useT } from "../../lib/i18n";
import { StreamingMarkdown } from "../chat/StreamingText";
import { Button, Spinner } from "../common";

export interface ScreenAskReplyCardProps {
	targetLabel: string;
	question: string;
	previewDataUrl: string | null;
	answer: string;
	streaming: boolean;
	error: string | null;
	canOpenInMain: boolean;
	onOpenInMain: () => void;
	onClose: () => void;
}

export function ScreenAskReplyCard({
	targetLabel,
	question,
	previewDataUrl,
	answer,
	streaming,
	error,
	canOpenInMain,
	onOpenInMain,
	onClose,
}: ScreenAskReplyCardProps) {
	const t = useT();

	return (
		<div
			data-screen-ask-reply-card=""
			className="flex h-screen w-screen flex-col overflow-hidden rounded-2xl border border-(--omp-border) bg-(--omp-bg-elevated) text-(--omp-text) shadow-(--omp-shadow-lg)"
		>
			<div className="drag-region flex shrink-0 items-center justify-between gap-2 border-b border-(--omp-border-muted) px-3.5 py-2.5">
				<div className="flex min-w-0 items-center gap-2">
					<Sparkles size={14} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate text-omp-xs font-semibold">{targetLabel}</span>
				</div>
				<div className="no-drag flex shrink-0 items-center gap-1">
					{canOpenInMain && (
						<Button size="sm" variant="secondary" onClick={onOpenInMain}>
							<ArrowUpRight size={12} className="mr-1" />
							{t("screenAsk.openInMain")}
						</Button>
					)}
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={onClose}
						className="rounded-lg p-1 text-(--omp-muted) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<X size={14} />
					</button>
				</div>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3.5">
				<div className="omp-bot-surface-subtle flex items-start gap-2.5 rounded-xl p-2.5">
					{previewDataUrl && (
						<img
							src={previewDataUrl}
							alt=""
							className="size-12 shrink-0 rounded-lg border border-(--omp-border-muted) object-cover"
						/>
					)}
					<div className="min-w-0 flex-1 text-omp-xs text-(--omp-text)">{question}</div>
				</div>

				<div className="min-h-0 flex-1 text-omp-xs leading-relaxed text-(--omp-text)">
					{error ? (
						<div className="rounded-xl border border-(--omp-error)/30 bg-(--omp-error-dim) p-3 text-(--omp-error)">
							{error}
						</div>
					) : streaming && !answer ? (
						<div className="flex items-center gap-2 py-4 text-(--omp-muted)">
							<Spinner size="sm" />
							<span>{t("bots.thinking")}</span>
						</div>
					) : (
						<StreamingMarkdown content={answer} smoothReveal={streaming} />
					)}
				</div>
			</div>

			<div className="flex shrink-0 items-center justify-between border-t border-(--omp-border-muted) px-3.5 py-2 text-omp-xxs text-(--omp-dim)">
				<span>{streaming ? t("bots.thinking") : t("screenAsk.escToClose")}</span>
				<span>Esc</span>
			</div>
		</div>
	);
}
