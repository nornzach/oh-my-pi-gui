/**
 * Inline mid-turn side answers (`steeringTarget: aside`), anchored above the
 * composer while the main agent works. Mirrors TUI `BtwAside`: accent left rail
 * that turns success-colored once a parsed `<inject>` request reaches main,
 * prose stripped of `<inject>` markup, `→ <request>` preview, copy & open-in-`/btw`
 * actions, and delivery / hand-back status notes.
 */
import {
	ArrowRight,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	Loader2,
	MessagesSquare,
	PanelRightOpen,
	Square,
	X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { RpcBtwAsideState } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { copyText, cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { MarkdownRenderer } from "../../lib/markdown";
import { useBtwStore } from "../../stores/btw";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { useReadOnlyTranscript } from "./transcript-mode";

const INJECT_OPEN = "<inject>";
const INJECT_CLOSE = "</inject>";

/** Strip a trailing partial prefix of `tag` (e.g. `<in` or `</inj`) while streaming. */
function stripTrailingTagPrefix(text: string, tag: string): string {
	const maxLen = Math.min(text.length, tag.length - 1);
	for (let len = maxLen; len > 0; len--) {
		if (text.endsWith(tag.slice(0, len))) return text.slice(0, -len);
	}
	return text;
}

/**
 * Split prose and `<inject>` request cleanly:
 * - Removes closed `<inject>...</inject>` blocks (including empty `<inject></inject>`) from prose.
 * - Handles unclosed trailing `<inject>...` blocks while streaming (even after an earlier closed block).
 * - Suppresses trailing partial `<inject>` / `</inject>` prefixes during live streaming.
 */
export function splitAsideAnswer(answer: string, streaming = false): { prose: string; request?: string } {
	let remaining = answer;
	let request: string | undefined;

	// Extract all closed `<inject>...</inject>` blocks; last non-empty block wins as the request.
	let prose = "";
	while (remaining.length > 0) {
		const open = remaining.indexOf(INJECT_OPEN);
		if (open === -1) {
			prose += remaining;
			remaining = "";
			break;
		}
		const close = remaining.indexOf(INJECT_CLOSE, open + INJECT_OPEN.length);
		if (close === -1) {
			// Unclosed trailing `<inject>` (streaming or malformed).
			prose += remaining.slice(0, open);
			const rawPending = remaining.slice(open + INJECT_OPEN.length);
			const cleanedPending = (streaming ? stripTrailingTagPrefix(rawPending, INJECT_CLOSE) : rawPending).trim();
			if (cleanedPending) request = cleanedPending;
			remaining = "";
			break;
		}
		prose += remaining.slice(0, open);
		const inner = remaining.slice(open + INJECT_OPEN.length, close).trim();
		if (inner) request = inner;
		remaining = remaining.slice(close + INJECT_CLOSE.length);
	}

	if (streaming) prose = stripTrailingTagPrefix(prose, INJECT_OPEN);
	return { prose: prose.trim(), ...(request ? { request } : {}) };
}

function AsideCard({
	aside,
	folded,
	onToggleFold,
	onDismiss,
	onCancel,
	onOpenInBtw,
}: {
	aside: RpcBtwAsideState;
	folded: boolean;
	onToggleFold: (id: string) => void;
	onDismiss: (id: string) => void;
	onCancel: (recordId: string) => Promise<void>;
	onOpenInBtw: (recordId: string) => void;
}) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const [cancelling, setCancelling] = useState(false);
	const cancellingRef = useRef(false);
	useEffect(() => {
		if (!copied) return undefined;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);

	const running = aside.status === "running";
	const prevRecordIdRef = useRef(aside.recordId);
	useEffect(() => {
		if (!running || prevRecordIdRef.current !== aside.recordId) {
			prevRecordIdRef.current = aside.recordId;
			cancellingRef.current = false;
			setCancelling(false);
		}
	}, [running, aside.recordId]);

	const handleCancel = async () => {
		if (!aside.recordId || cancellingRef.current) return;
		cancellingRef.current = true;
		setCancelling(true);
		try {
			await onCancel(aside.recordId);
		} finally {
			cancellingRef.current = false;
			setCancelling(false);
		}
	};
	const { prose, request } = splitAsideAnswer(aside.answer, running);
	const effectiveRequest = aside.injectedText?.trim() || request;
	const copyable = prose || effectiveRequest || "";
	const passed = aside.delivery === "sent" && effectiveRequest !== undefined;
	const hasError = aside.status === "error" && Boolean(aside.error);
	const statusNote = aside.handBack
		? aside.handBack === "agent"
			? { text: t("btw.aside.handBackAgent"), tone: "text-(--omp-dim)" }
			: { text: t("btw.aside.handBackEditor"), tone: "text-(--omp-dim)" }
		: effectiveRequest !== undefined && aside.delivery
			? aside.delivery === "sending"
				? { text: t("btw.aside.deliverySending"), tone: "text-(--omp-dim)" }
				: aside.delivery === "sent"
					? { text: t("btw.aside.deliverySent"), tone: "text-(--omp-success)" }
					: { text: t("btw.aside.deliveryFailed"), tone: "text-(--omp-warning)" }
			: null;
	const hasCollapsibleBody = Boolean(prose || hasError || statusNote);
	const isFolded = hasCollapsibleBody && folded;

	return (
		<div
			data-aside-id={aside.id}
			data-aside-passed={passed || undefined}
			data-aside-folded={isFolded || undefined}
			className={cx(
				"rounded-xl border border-(--omp-border-muted) border-l-2 bg-(--omp-custom-msg-bg) px-3.5 py-2 shadow-(--omp-shadow-sm)",
				hasError ? "border-l-(--omp-error)" : passed ? "border-l-(--omp-success)" : "border-l-(--omp-accent)",
			)}
		>
			<div className="flex items-center gap-1.5">
				{hasCollapsibleBody && (
					<button
						type="button"
						aria-expanded={!isFolded}
						aria-label={isFolded ? t("btw.aside.expand") : t("btw.aside.collapse")}
						title={isFolded ? t("btw.aside.expand") : t("btw.aside.collapse")}
						onClick={() => onToggleFold(aside.id)}
						className="omp-pressable shrink-0 rounded p-0.5 text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						{isFolded ? (
							<ChevronRight aria-hidden="true" size={12} />
						) : (
							<ChevronDown aria-hidden="true" size={12} />
						)}
					</button>
				)}
				<span
					className={cx(
						"inline-flex shrink-0 items-center gap-1 text-omp-xs font-semibold",
						hasError ? "text-(--omp-error)" : "text-(--omp-accent)",
					)}
				>
					<MessagesSquare aria-hidden="true" size={12} />
					{t("btw.aside.label")}
				</span>
				<span className="min-w-0 flex-1 truncate text-omp-xs text-(--omp-muted)" title={aside.question}>
					{aside.question}
				</span>
				{isFolded && hasError && (
					<span className="shrink-0 text-omp-xxs font-medium text-(--omp-error)" title={aside.error}>
						{t("btw.statusError")}
					</span>
				)}
				{copyable && (
					<button
						type="button"
						aria-label={t("btw.copy")}
						title={t("btw.copy")}
						onClick={() => {
							void copyText(copyable).then(ok => {
								if (ok) setCopied(true);
							});
						}}
						className="omp-pressable shrink-0 rounded p-0.5 text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						{copied ? (
							<Check aria-hidden="true" size={12} className="text-(--omp-success)" />
						) : (
							<Copy aria-hidden="true" size={12} />
						)}
					</button>
				)}
				{aside.recordId && (
					<button
						type="button"
						aria-label={t("btw.aside.openInBtw")}
						title={t("btw.aside.openInBtw")}
						onClick={() => onOpenInBtw(aside.recordId!)}
						className="omp-pressable shrink-0 rounded p-0.5 text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<PanelRightOpen aria-hidden="true" size={12} />
					</button>
				)}
				{running ? (
					<span className="inline-flex shrink-0 items-center gap-1">
						<Loader2 aria-hidden="true" size={12} className="animate-spin text-(--omp-accent)" />
						{aside.recordId && (
							<button
								type="button"
								disabled={cancelling}
								aria-label={t("btw.cancel")}
								title={t("btw.cancel")}
								onClick={() => void handleCancel()}
								className="omp-pressable rounded p-0.5 text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-50"
							>
								<Square aria-hidden="true" size={10} fill="currentColor" />
							</button>
						)}
					</span>
				) : (
					<button
						type="button"
						aria-label={t("common.close")}
						onClick={() => onDismiss(aside.id)}
						className="omp-pressable shrink-0 rounded p-0.5 text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
					>
						<X aria-hidden="true" size={12} />
					</button>
				)}
			</div>
			{!isFolded && prose && (
				<div className="mt-1.5 text-omp-sm text-(--omp-text-secondary)">
					<MarkdownRenderer content={prose} />
				</div>
			)}
			{effectiveRequest && (
				<div className="mt-1.5 flex items-start gap-1.5 text-omp-xs text-(--omp-muted)">
					<ArrowRight aria-hidden="true" size={12} className="mt-0.5 shrink-0 text-(--omp-accent)" />
					<span className="min-w-0 break-words whitespace-pre-wrap">{effectiveRequest}</span>
				</div>
			)}
			{!isFolded && hasError && <div className="mt-1.5 text-omp-xs text-(--omp-error)">{aside.error}</div>}
			{!isFolded && statusNote && (
				<div aria-live="polite" className={cx("mt-1.5 text-omp-xxs font-medium", statusNote.tone)}>
					{statusNote.text}
				</div>
			)}
		</div>
	);
}

export function InlineAsideDock() {
	const t = useT();
	const readOnly = useReadOnlyTranscript();
	const asides = useBtwStore(state => state.asides);
	const dismissAside = useBtwStore(state => state.dismissAside);
	const cancelAside = useBtwStore(state => state.cancel);
	const selectRecord = useBtwStore(state => state.select);
	const [foldOverrides, setFoldOverrides] = useState<Record<string, boolean>>({});
	// Prune overrides for asides cleared on turn boundaries (`clearSettledAsides`) or store reset.
	useEffect(() => {
		setFoldOverrides(prev => {
			const keys = Object.keys(prev);
			if (keys.length === 0) return prev;
			const activeIds = new Set(asides.map(aside => aside.id));
			let changed = false;
			const next: Record<string, boolean> = {};
			for (const id of keys) {
				if (activeIds.has(id)) next[id] = prev[id];
				else changed = true;
			}
			return changed ? next : prev;
		});
	}, [asides]);
	const toggleFold = (id: string, currentlyFolded: boolean) =>
		setFoldOverrides(prev => ({ ...prev, [id]: !currentlyFolded }));
	if (readOnly !== null || asides.length === 0) return null;
	const latestId = asides.at(-1)?.id;
	return (
		<div className="mb-2 flex max-h-64 w-full shrink-0 flex-col gap-2 overflow-y-auto">
			{asides.map(aside => {
				const defaultFolded = aside.id !== latestId && aside.status !== "running";
				const folded = foldOverrides[aside.id] ?? defaultFolded;
				return (
					<AsideCard
						key={aside.id}
						aside={aside}
						folded={folded}
						onToggleFold={id => toggleFold(id, folded)}
						onDismiss={id => {
							setFoldOverrides(prev => {
								if (!(id in prev)) return prev;
								const next = { ...prev };
								delete next[id];
								return next;
							});
							dismissAside(id);
						}}
						onCancel={recordId =>
							cancelAside(recordId).catch(cause => {
								toast({ variant: "error", title: t("btw.cancel"), message: describeError(cause) });
							})
						}
						onOpenInBtw={recordId => {
							selectRecord(recordId);
							useUiStore.getState().setPanelTab("btw");
						}}
					/>
				);
			})}
		</div>
	);
}
