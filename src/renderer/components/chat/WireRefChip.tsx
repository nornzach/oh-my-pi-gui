import { Cpu, Film, Image as ImageIcon, Lock, Paperclip } from "lucide-react";
import { useEffect, useMemo } from "react";
import { previewFile } from "../../lib/file-actions";
import { useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import { parseWireRefId, type WireRefKind } from "../../lib/wire-refs";
import { ensureAtomRefLoaded, useAtomRefsStore } from "../../stores/atom-refs";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";

const KIND_ICON: Record<WireRefKind, typeof ImageIcon> = {
	IMG: ImageIcon,
	VID: Film,
	ATT: Paperclip,
	MDL: Cpu,
	SEC: Lock,
};

function fallbackLabel(
	kind: WireRefKind,
	n: number,
	t: (key: string, params?: Record<string, string | number>) => string,
) {
	switch (kind) {
		case "IMG":
			return t("wireRef.image", { n });
		case "VID":
			return t("wireRef.video", { n });
		case "ATT":
			return t("wireRef.attachment", { n });
		case "MDL":
			return t("wireRef.model", { n });
		case "SEC":
			return t("wireRef.secret", { n });
	}
}

export function WireRefChip({ refId }: { refId: string }) {
	const parsed = useMemo(() => parseWireRefId(refId), [refId]);
	const t = useT();
	const tabRpc = useTabRpc();
	const tabId = useRuntimeTabId() ?? "default";
	const sessionId = useSessionStore(s => s.sessionId) ?? "none";
	const ready = useSessionStore(s => s.status) === "ready";
	const sessionKey = `${tabId}:${sessionId}`;
	const info = useAtomRefsStore(s => s.bySession[sessionKey]?.refs[refId]);
	const hasParsed = parsed !== null;

	useEffect(() => {
		if (!hasParsed || !ready) return;
		ensureAtomRefLoaded(sessionKey, refId, tabRpc);
	}, [hasParsed, ready, sessionKey, refId, tabRpc]);

	if (!parsed) return <span>{`$$${refId}$$`}</span>;

	const Icon = KIND_ICON[parsed.kind];
	const localizedFallback = fallbackLabel(parsed.kind, parsed.n, t);
	// Preserve localized labels for generic/ephemeral refs so non-English UIs never flash to English.
	const label =
		parsed.kind === "ATT"
			? localizedFallback
			: parsed.kind === "SEC"
				? info && !info.ephemeral && info.secretId
					? `@s:${info.secretId}`
					: localizedFallback
				: parsed.kind === "IMG" || parsed.kind === "VID"
					? info?.sourcePath
						? info.label
						: localizedFallback
					: (info?.label ?? localizedFallback);
	const tooltipParts: string[] = [label];
	if (info?.dims) tooltipParts.push(`${info.dims.w}×${info.dims.h}`);
	if (info?.selector && info.selector !== label) tooltipParts.push(info.selector);
	if (info?.sourcePath) tooltipParts.push(info.sourcePath);
	if (info?.detail) tooltipParts.push(info.detail);
	if (parsed.kind === "SEC") tooltipParts.push(t("wireRef.secretHiddenHint"));
	const title = tooltipParts.join(" · ");

	const clickable = Boolean(info?.sourcePath && (parsed.kind === "IMG" || parsed.kind === "VID"));
	const accentClass =
		parsed.kind === "SEC"
			? "border-(--omp-warning)/40 text-(--omp-warning)"
			: parsed.kind === "MDL"
				? "border-(--omp-accent)/40 text-(--omp-accent)"
				: "border-(--omp-border-muted) text-(--omp-text-secondary)";

	if (clickable && info?.sourcePath) {
		const path = info.sourcePath;
		return (
			<button
				type="button"
				data-wire-ref-chip={refId}
				title={title}
				onClick={() => previewFile(path)}
				className={`omp-pressable mx-0.5 inline-flex max-w-[240px] items-center gap-1 rounded-md border bg-(--omp-code-bg) px-1.5 py-0.5 align-baseline font-mono text-[0.85em] leading-[1.2] hover:border-(--omp-accent) hover:text-(--omp-text) ${accentClass}`}
			>
				<Icon size={11} aria-hidden className="shrink-0 opacity-85" />
				<span className="truncate">{label}</span>
			</button>
		);
	}

	return (
		<span
			data-wire-ref-chip={refId}
			title={title}
			className={`mx-0.5 inline-flex max-w-[240px] items-center gap-1 rounded-md border bg-(--omp-code-bg) px-1.5 py-0.5 align-baseline font-mono text-[0.85em] leading-[1.2] ${accentClass}`}
		>
			<Icon size={11} aria-hidden className="shrink-0 opacity-85" />
			<span className="truncate">{label}</span>
		</span>
	);
}
