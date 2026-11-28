import { useState } from "react";
import { sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { PREVIEW_SCROLL_MD, READ_PREVIEW_LINES } from "../../lib/preview";
import { CollapseButton } from "../common/Collapse";

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object";
}

export function ShellTracePreview({ trace }: { trace: unknown }) {
	const [open, setOpen] = useState(false);
	const t = useT();
	if (!record(trace) || trace.v !== 1 || !Array.isArray(trace.history) || !trace.history.length) return null;
	return (
		<div>
			<button
				className="text-omp-xs text-(--omp-link)"
				type="button"
				aria-expanded={open}
				onClick={() => setOpen(!open)}
			>
				{t("parity.trace")} · {trace.history.length}
				{trace.historyTruncated ? "+" : ""}
			</button>
			{open && (
				<>
					<ol className={`${PREVIEW_SCROLL_MD} font-mono text-omp-xs text-(--omp-muted)`}>
						{trace.history
							.slice(-READ_PREVIEW_LINES)
							.filter(record)
							.map((event, index) => {
								const argv = Array.isArray(event.argv)
									? event.argv.filter(arg => typeof arg === "string").join(" ")
									: "";
								const detail =
									argv ||
									(typeof event.text === "string"
										? event.text
										: typeof event.name === "string"
											? event.name
											: "");
								return (
									<li
										key={typeof event.seq === "number" ? event.seq : index}
										className="whitespace-pre-wrap wrap-anywhere"
									>
										<span>{typeof event.t_ns === "number" ? `${(event.t_ns / 1e9).toFixed(2)}s` : ""}</span> ·{" "}
										{typeof event.kind === "string" ? event.kind : ""}{" "}
										{sanitizeToolText(detail.slice(0, 480))}
										{typeof event.status === "number"
											? ` · ${t("tools.bash.exit", { code: event.status })}`
											: ""}
									</li>
								);
							})}
					</ol>
					<CollapseButton label={t("dock.collapse")} onClick={() => setOpen(false)} />
				</>
			)}
		</div>
	);
}
