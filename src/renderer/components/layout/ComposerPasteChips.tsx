import { ClipboardPaste, FileText, Maximize2, Pencil, X } from "lucide-react";
import { useMemo } from "react";
import { useT } from "../../lib/i18n";
import { findPasteMarkers } from "../../lib/paste-blobs";

interface ComposerPasteChipsProps {
	draft: string;
	readOnly: boolean;
	onExpand: (start: number) => void;
	onEdit: (start: number) => void;
	onRemove: (start: number) => void;
	onExpandAll: () => void;
}

export function ComposerPasteChips({
	draft,
	readOnly,
	onExpand,
	onEdit,
	onRemove,
	onExpandAll,
}: ComposerPasteChipsProps) {
	const t = useT();
	const markers = useMemo(() => findPasteMarkers(draft), [draft]);
	if (markers.length === 0) return null;

	return (
		<div
			className="mb-3 rounded-xl border border-(--omp-border-muted) bg-transparent p-2"
			data-composer-pastes
			role="group"
			aria-label={t("input.paste.trayLabel")}
		>
			<div className="mb-1.5 flex items-center justify-between gap-2 px-1">
				<span className="flex min-w-0 items-center gap-1.5 text-omp-xs font-medium text-(--omp-dim)">
					<ClipboardPaste aria-hidden size={13} />
					<span className="truncate">{t("input.paste.trayLabel")}</span>
					<span className="rounded-full bg-(--omp-selected-bg) px-1.5 tabular-nums text-(--omp-muted)">
						{markers.length}
					</span>
				</span>
				{markers.length > 1 && (
					<button
						type="button"
						disabled={readOnly}
						onClick={onExpandAll}
						className="omp-pressable shrink-0 rounded-md px-1.5 py-0.5 text-omp-xs font-medium text-(--omp-accent) hover:bg-(--omp-accent-dim) disabled:cursor-not-allowed disabled:opacity-40"
					>
						{t("input.paste.expandAll")}
					</button>
				)}
			</div>
			<div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto pr-1">
				{markers.map(({ id, start, blob }) => {
					const preview =
						blob.content
							.split("\n")
							.find(line => line.trim().length > 0)
							?.trim() ?? "";
					const meta = t("input.paste.title", {
						lines: blob.lineCount.toLocaleString(),
						chars: blob.charCount.toLocaleString(),
					});
					const occurrence = markers.filter(candidate => candidate.id === id && candidate.start <= start).length;
					const suffix = occurrence > 1 ? ` · ${t("input.paste.occurrence", { occurrence })}` : "";
					const label = `${t("input.paste.item", { id })}${suffix}`;
					const editLabel = `${t("input.paste.editLabel", { id })}${suffix}`;
					const expandLabel = `${t("input.paste.expandLabel", { id })}${suffix}`;
					const removeLabel = `${t("input.paste.removeLabel", { id })}${suffix}`;
					return (
						<div
							key={`${id}:${start}`}
							className="group flex min-w-0 max-w-full items-center gap-1 rounded-lg border border-(--omp-border-muted) bg-transparent py-1 pr-1 pl-1 transition-colors hover:border-(--omp-border-accent) hover:bg-(--omp-selected-bg) focus-within:border-(--omp-border-accent)"
							data-composer-paste={`${id}:${start}`}
						>
							<span className="grid size-7 shrink-0 place-items-center rounded-md bg-(--omp-accent-dim) text-(--omp-accent)">
								<FileText aria-hidden size={14} />
							</span>
							<button
								type="button"
								disabled={readOnly}
								onClick={() => onEdit(start)}
								title={t("input.paste.edit")}
								aria-label={editLabel}
								className="min-w-0 max-w-56 rounded-md px-1 py-0.5 text-left focus-visible:outline-2 focus-visible:outline-(--omp-accent) disabled:cursor-not-allowed"
							>
								<span className="flex items-center gap-1 text-omp-xs font-medium text-(--omp-text)">
									<Pencil aria-hidden size={10} className="shrink-0 text-(--omp-dim)" />
									{label}
								</span>
								<span className="block truncate text-omp-xxs text-(--omp-dim)">{preview || meta}</span>
							</button>
							<div className="flex shrink-0 items-center">
								<button
									type="button"
									disabled={readOnly}
									onClick={() => onExpand(start)}
									title={t("input.paste.expand")}
									aria-label={expandLabel}
									className="grid size-6 place-items-center rounded-md text-(--omp-muted) transition-colors hover:bg-(--omp-selected-bg) hover:text-(--omp-text) focus-visible:outline-2 focus-visible:outline-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-40"
								>
									<Maximize2 aria-hidden size={12} />
								</button>
								<button
									type="button"
									disabled={readOnly}
									onClick={() => onRemove(start)}
									title={t("input.paste.remove")}
									aria-label={removeLabel}
									className="grid size-6 place-items-center rounded-md text-(--omp-muted) transition-colors hover:bg-(--omp-error-dim) hover:text-(--omp-error) focus-visible:outline-2 focus-visible:outline-(--omp-accent) disabled:cursor-not-allowed disabled:opacity-40"
								>
									<X aria-hidden size={12} />
								</button>
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}
