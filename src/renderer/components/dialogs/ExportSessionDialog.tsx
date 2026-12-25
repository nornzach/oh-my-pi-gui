import { Code2, Download, FileJson, FileText, Printer } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { describeError } from "../../lib/errors";
import { exportSession, type SessionExportFormat } from "../../lib/export-session";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Modal } from "../common";

const FORMATS: ReadonlyArray<{
	id: SessionExportFormat;
	labelKey: string;
	descKey: string;
	icon: typeof FileText;
}> = [
	{
		id: "markdown",
		labelKey: "exportDialog.format.markdown",
		descKey: "exportDialog.format.markdownDesc",
		icon: FileText,
	},
	{ id: "html", labelKey: "exportDialog.format.html", descKey: "exportDialog.format.htmlDesc", icon: Code2 },
	{ id: "json", labelKey: "exportDialog.format.json", descKey: "exportDialog.format.jsonDesc", icon: FileJson },
	{ id: "pdf", labelKey: "exportDialog.format.pdf", descKey: "exportDialog.format.pdfDesc", icon: Printer },
];

export function ExportSessionDialog() {
	const t = useT();
	const open = useUiStore(s => s.exportSessionOpen);
	const close = useUiStore(s => s.closeExportSession);
	const [format, setFormat] = useState<SessionExportFormat>("markdown");
	const [includeThinking, setIncludeThinking] = useState(true);
	const [includeTools, setIncludeTools] = useState(true);
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const run = async () => {
		if (busyRef.current || busy) return;
		busyRef.current = true;
		setBusy(true);
		try {
			const saved = await exportSession(format, { includeThinking, includeTools });
			if (saved && mountedRef.current) close();
		} catch (cause) {
			toast({ variant: "error", message: describeError(cause) });
		} finally {
			busyRef.current = false;
			if (mountedRef.current) setBusy(false);
		}
	};

	const supportsFilters = format !== "html";

	return (
		<Modal
			open={open}
			onClose={() => {
				if (!busyRef.current && !busy) close();
			}}
			title={t("exportDialog.title")}
			size="md"
		>
			<div className="flex flex-col gap-3">
				<div className="grid grid-cols-2 gap-2">
					{FORMATS.map(option => {
						const Icon = option.icon;
						const active = format === option.id;
						return (
							<button
								key={option.id}
								type="button"
								disabled={busy}
								aria-pressed={active}
								onClick={() => setFormat(option.id)}
								className={cx(
									"omp-pressable flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:opacity-50",
									active
										? "border-(--omp-accent) bg-(--omp-selected-bg) text-(--omp-text)"
										: "border-(--omp-border-muted) text-(--omp-muted) hover:border-(--omp-border) hover:text-(--omp-text)",
								)}
							>
								<Icon size={15} className={cx("mt-0.5 shrink-0", active && "text-(--omp-accent)")} />
								<span className="min-w-0">
									<span className="block text-omp-sm font-semibold">{t(option.labelKey)}</span>
									<span className="mt-0.5 block text-omp-xs text-(--omp-dim)">{t(option.descKey)}</span>
								</span>
							</button>
						);
					})}
				</div>
				{supportsFilters && (
					<div className="flex flex-col gap-2 rounded-lg border border-(--omp-border-muted) px-3 py-2.5">
						<label className="flex cursor-pointer items-center gap-2 text-omp-sm text-(--omp-text)">
							<input
								type="checkbox"
								disabled={busy}
								checked={includeThinking}
								onChange={event => setIncludeThinking(event.target.checked)}
								className="h-3.5 w-3.5 accent-(--omp-accent)"
							/>
							<span>{t("exportDialog.includeThinking")}</span>
						</label>
						<label className="flex cursor-pointer items-center gap-2 text-omp-sm text-(--omp-text)">
							<input
								type="checkbox"
								disabled={busy}
								checked={includeTools}
								onChange={event => setIncludeTools(event.target.checked)}
								className="h-3.5 w-3.5 accent-(--omp-accent)"
							/>
							<span>{t("exportDialog.includeTools")}</span>
						</label>
					</div>
				)}
				<div className="flex justify-end gap-2 pt-1">
					<Button variant="ghost" size="sm" onClick={close} disabled={busy}>
						{t("common.cancel")}
					</Button>
					<Button
						variant="primary"
						size="sm"
						loading={busy}
						icon={<Download size={13} />}
						onClick={() => void run()}
					>
						{t("exportDialog.export")}
					</Button>
				</div>
			</div>
		</Modal>
	);
}
