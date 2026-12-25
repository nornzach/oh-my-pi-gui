import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { copyText, cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { toast } from "../../stores/toast";

export function CopyButton({ text, className }: { text: string; className?: string }) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const timerRef = useRef<number | null>(null);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (timerRef.current !== null) {
				window.clearTimeout(timerRef.current);
				timerRef.current = null;
			}
		};
	}, []);

	const label = t(copied ? "mcp.card.copied" : "mcp.card.copy");
	return (
		<button
			className={cx(
				"inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-omp-xs transition-colors",
				copied ? "text-(--omp-success)" : "text-(--omp-dim) hover:text-(--omp-text)",
				className,
			)}
			onClick={async () => {
				const ok = await copyText(text).catch(() => false);
				if (!mountedRef.current) return;
				if (!ok) {
					toast({ variant: "error", message: t("copySelector.failed") });
					return;
				}
				setCopied(true);
				if (timerRef.current !== null) window.clearTimeout(timerRef.current);
				timerRef.current = window.setTimeout(() => {
					timerRef.current = null;
					if (mountedRef.current) setCopied(false);
				}, 1400);
			}}
			title={label}
			type="button"
		>
			{copied ? <Check size={11} /> : <Copy size={11} />}
			{label}
		</button>
	);
}
