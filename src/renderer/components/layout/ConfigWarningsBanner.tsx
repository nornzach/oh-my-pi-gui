/**
 * Configuration warnings the sidecar collected — the GUI counterpart of the
 * TUI header's "Warning: …" rows. A broken models.yml, an extension that failed
 * to load, an invalid WATCHDOG.yml, or a missing default model otherwise fail
 * silently here. Proxies Main kept from the agent join them, since nothing else
 * would say why requests stopped using them. Dismissed warnings stay hidden
 * across session changes in the same window.
 */

import { AlertTriangle, ChevronDown, ChevronUp, X } from "lucide-react";
import { useState } from "react";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";

export function ConfigWarningsBanner() {
	const t = useT();
	const configWarnings = useSessionStore(s => s.configWarnings);
	const proxyWarnings = useSessionStore(s => s.proxyWarnings);
	const dismissed = useUiStore(s => s.dismissedConfigWarnings);
	const [expanded, setExpanded] = useState(false);
	const warnings = [
		...proxyWarnings.map(dropped => {
			const names = dropped.source === "environment" ? dropped.names : undefined;
			return {
				key: `proxy:${dropped.source}:${JSON.stringify(names?.toSorted() ?? [])}`,
				text: t(`proxy.dropped.${dropped.source}`, names ? { names: names.join(", ") } : undefined),
			};
		}),
		...configWarnings.map(text => ({ key: `config:${text}`, text: describeError(text) })),
	].filter(warning => !dismissed.has(warning.key));
	if (warnings.length === 0) return null;
	const multiple = warnings.length > 1;

	return (
		<div
			role="status"
			className="flex items-start gap-3 border-b border-[var(--omp-warning)]/30 bg-[var(--omp-warning-dim)] px-4 py-2.5"
		>
			<AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--omp-warning)]" />
			<div className="min-w-0 flex-1">
				<div className="text-omp-md font-medium text-[var(--omp-warning)]">
					{multiple ? t("configWarnings.titleMany", { count: warnings.length }) : t("configWarnings.title")}
				</div>
				{expanded ? (
					<ul className="mt-1 space-y-1">
						{warnings.map(({ key, text }) => (
							<li key={key} className="whitespace-pre-wrap break-words text-omp-sm text-[var(--omp-muted)]">
								{text}
							</li>
						))}
					</ul>
				) : (
					<div className="truncate text-omp-sm text-[var(--omp-muted)]" title={warnings[0]?.text}>
						{warnings[0]?.text}
					</div>
				)}
			</div>
			{(multiple || (warnings[0]?.text.length ?? 0) > 80) && (
				<button
					type="button"
					onClick={() => setExpanded(open => !open)}
					className="omp-pressable flex shrink-0 items-center gap-1 rounded-md border border-[var(--omp-border-muted)] px-2.5 py-1 text-omp-sm font-medium text-[var(--omp-text)] hover:bg-[var(--omp-selected-bg)]"
				>
					{expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
					{expanded ? t("configWarnings.showLess") : t("configWarnings.showAll")}
				</button>
			)}
			<button
				type="button"
				onClick={() => {
					useUiStore.getState().dismissConfigWarnings(warnings.map(warning => warning.key));
					setExpanded(false);
				}}
				aria-label={t("common.close")}
				className="omp-pressable flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
			>
				<X size={14} />
			</button>
		</div>
	);
}
