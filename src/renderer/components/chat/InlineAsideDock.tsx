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
	RotateCw,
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
const INJECT_SELF_PREFIX = "<inject/>";

/** Strip a trailing partial prefix of `<inject>`, `<inject/>`, `<inject />`, or `</inject>` while streaming. */
function stripTrailingTagPrefix(text: string, tag: string): string {
	const maxLen = Math.min(text.length, tag.length - 1);
	for (let len = maxLen; len > 0; len--) {
		if (text.endsWith(tag.slice(0, len))) return text.slice(0, -len);
	}
	return text;
}

function stripTrailingOpenInjectPrefix(text: string): string {
	const strippedSpaced = text.replace(/<inject\s+\/?$/, "");
	if (strippedSpaced !== text) return strippedSpaced;
	const strippedSelf = stripTrailingTagPrefix(text, INJECT_SELF_PREFIX);
	if (strippedSelf !== text) return strippedSelf;
	return stripTrailingTagPrefix(text, INJECT_OPEN);
}

const INJECT_SELF_RE = /<inject\s*\/>/g;

function findLastSelfClosing(text: string): { start: number; end: number } | undefined {
	let last: { start: number; end: number } | undefined;
	for (const match of text.matchAll(INJECT_SELF_RE)) {
		if (match.index === undefined) continue;
		last = { start: match.index, end: match.index + match[0].length };
	}
	return last;
}

/**
 * Split prose and `<inject>` / verbatim `<inject/>` request mirroring Core's `splitBtwInject`:
 * - Anchors on the last closed paired `<inject>...</inject>` or self-closing `<inject/>` tag
 *   so an `<inject>` mention in prose never swallows text before a later real block.
 * - Resolves verbatim `<inject/>` or empty `<inject></inject>` against `question` when provided.
 * - Handles unclosed trailing `<inject>...` blocks and partial tag prefixes only while streaming.
 */
export function splitAsideAnswer(
	answer: string,
	streaming = false,
	question?: string,
): { prose: string; request?: string; verbatim?: boolean } {
	const trimmedQuestion = question?.trim();
	const lastClose = answer.lastIndexOf(INJECT_CLOSE);
	const pairedOpen = lastClose === -1 ? -1 : answer.lastIndexOf(INJECT_OPEN, lastClose - INJECT_OPEN.length);
	const selfClosing = findLastSelfClosing(answer);

	let prefix: string;
	let suffix = "";
	let request: string | undefined;
	let verbatim = false;

	if (selfClosing !== undefined && (pairedOpen === -1 || selfClosing.start > pairedOpen)) {
		prefix = answer.slice(0, selfClosing.start);
		suffix = answer.slice(selfClosing.end);
		if (trimmedQuestion) {
			request = trimmedQuestion;
			verbatim = true;
		}
	} else if (pairedOpen !== -1) {
		const close = answer.indexOf(INJECT_CLOSE, pairedOpen + INJECT_OPEN.length);
		prefix = answer.slice(0, pairedOpen);
		suffix = answer.slice(close + INJECT_CLOSE.length);
		const inner = answer.slice(pairedOpen + INJECT_OPEN.length, close).trim();
		if (inner) {
			request = inner;
			verbatim = trimmedQuestion !== undefined && inner === trimmedQuestion;
		} else if (trimmedQuestion) {
			request = trimmedQuestion;
			verbatim = true;
		}
	} else if (streaming) {
		const open = answer.lastIndexOf(INJECT_OPEN);
		if (open !== -1) {
			prefix = answer.slice(0, open);
			const pending = stripTrailingTagPrefix(answer.slice(open + INJECT_OPEN.length), INJECT_CLOSE).trim();
			if (pending) request = pending;
		} else {
			prefix = stripTrailingOpenInjectPrefix(answer);
		}
	} else {
		return { prose: answer.trim() };
	}

	// While streaming after a closed block, check if a new unclosed `<inject>...` opened in the suffix.
	if (streaming && suffix) {
		const nextOpen = suffix.lastIndexOf(INJECT_OPEN);
		if (nextOpen !== -1) {
			const pending = stripTrailingTagPrefix(suffix.slice(nextOpen + INJECT_OPEN.length), INJECT_CLOSE).trim();
			suffix = suffix.slice(0, nextOpen);
			if (pending) {
				request = pending;
				verbatim = false;
			}
		} else {
			suffix = stripTrailingOpenInjectPrefix(suffix);
		}
	}

	// Strip any earlier closed `<inject>` blocks from `prefix` cleanly (also backwards, matching Core).
	let cleanPrefix = prefix.replace(INJECT_SELF_RE, "");
	for (;;) {
		const prevClose = cleanPrefix.lastIndexOf(INJECT_CLOSE);
		const prevOpen = prevClose === -1 ? -1 : cleanPrefix.lastIndexOf(INJECT_OPEN, prevClose - INJECT_OPEN.length);
		if (prevOpen === -1) break;
		const close = cleanPrefix.indexOf(INJECT_CLOSE, prevOpen + INJECT_OPEN.length);
		cleanPrefix = cleanPrefix.slice(0, prevOpen) + cleanPrefix.slice(close + INJECT_CLOSE.length);
	}
	const prose = (cleanPrefix + suffix).trim();
	return { prose, ...(request ? { request } : {}), ...(verbatim ? { verbatim: true } : {}) };
}

function AsideCard({
	aside,
	folded,
	canRetryRecord,
	onToggleFold,
	onDismiss,
	onCancel,
	onRetrySteer,
	onOpenInBtw,
}: {
	aside: RpcBtwAsideState;
	folded: boolean;
	canRetryRecord: boolean;
	onToggleFold: (id: string) => void;
	onDismiss: (id: string) => void;
	onCancel: (recordId: string) => Promise<void>;
	onRetrySteer: (recordId: string) => Promise<void>;
	onOpenInBtw: (recordId: string) => void;
}) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const [cancelling, setCancelling] = useState(false);
	const [retrying, setRetrying] = useState(false);
	const cancellingRef = useRef(false);
	const retryingRef = useRef(false);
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
			if (cancellingRef.current) {
				cancellingRef.current = false;
				setCancelling(false);
			}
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
	const handleRetrySteer = async () => {
		if (!aside.recordId || retryingRef.current) return;
		retryingRef.current = true;
		setRetrying(true);
		try {
			await onRetrySteer(aside.recordId);
		} finally {
			retryingRef.current = false;
			setRetrying(false);
		}
	};
	const { prose, request, verbatim: parsedVerbatim } = splitAsideAnswer(aside.answer, running, aside.question);
	const effectiveRequest = aside.injectedText?.trim() || request;
	const isVerbatimEcho =
		(aside.verbatim === true || parsedVerbatim === true) &&
		effectiveRequest !== undefined &&
		effectiveRequest.trim() === aside.question.trim();
	const copyable = prose || effectiveRequest || "";
	const passed = aside.delivery === "sent" && effectiveRequest !== undefined;
	const hasError = aside.status === "error" && Boolean(aside.error);
	const statusNote = aside.staged
		? { text: t("btw.aside.doubleEnterHint"), tone: "text-(--omp-dim)" }
		: aside.handBack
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
	const canRetrySteer = canRetryRecord && aside.delivery === "failed" && Boolean(aside.recordId) && !aside.handBack;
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
			{effectiveRequest && !isVerbatimEcho && (
				<div className="mt-1.5 flex items-start gap-1.5 text-omp-xs text-(--omp-muted)">
					<ArrowRight aria-hidden="true" size={12} className="mt-0.5 shrink-0 text-(--omp-accent)" />
					<span className="min-w-0 break-words whitespace-pre-wrap">{effectiveRequest}</span>
				</div>
			)}
			{!isFolded && hasError && <div className="mt-1.5 text-omp-xs text-(--omp-error)">{aside.error}</div>}
			{!isFolded && statusNote && (
				<div
					aria-live="polite"
					className={cx("mt-1.5 flex items-center gap-2 text-omp-xxs font-medium", statusNote.tone)}
				>
					<span>{statusNote.text}</span>
					{canRetrySteer && (
						<button
							type="button"
							disabled={retrying}
							onClick={() => void handleRetrySteer()}
							className="omp-pressable inline-flex items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs text-(--omp-text) hover:bg-(--omp-selected-bg) disabled:opacity-50"
						>
							<RotateCw aria-hidden="true" size={10} className={retrying ? "animate-spin" : undefined} />
							{t("btw.aside.retrySteer")}
						</button>
					)}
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
	const injectAside = useBtwStore(state => state.inject);
	const selectRecord = useBtwStore(state => state.select);
	const [foldOverrides, setFoldOverrides] = useState<Record<string, boolean>>({});
	const foldOverridesRef = useRef(foldOverrides);
	foldOverridesRef.current = foldOverrides;
	const asideIdsKey = asides.map(aside => aside.id).join("\0");
	// Prune overrides for asides cleared on turn boundaries (`clearSettledAsides`) or store reset.
	// Keyed on the primitive ID list rather than `asides` so streaming `btw_aside_delta`
	// frames never re-trigger `setFoldOverrides` (which trips React 19 #185 under SyncLane).
	useEffect(() => {
		const current = foldOverridesRef.current;
		const keys = Object.keys(current);
		if (keys.length === 0) return;
		const activeIds = new Set(asideIdsKey ? asideIdsKey.split("\0") : []);
		if (keys.every(id => activeIds.has(id))) return;
		setFoldOverrides(prev => {
			let changed = false;
			const next: Record<string, boolean> = {};
			for (const id of Object.keys(prev)) {
				if (activeIds.has(id)) next[id] = prev[id];
				else changed = true;
			}
			return changed ? next : prev;
		});
	}, [asideIdsKey]);
	const toggleFold = (id: string, currentlyFolded: boolean) =>
		setFoldOverrides(prev => ({ ...prev, [id]: !currentlyFolded }));
	if (readOnly !== null || asides.length === 0) return null;
	const latestId = asides.at(-1)?.id;
	return (
		<div className="mb-2 flex max-h-64 w-full shrink-0 flex-col gap-2 overflow-y-auto">
			{asides.map(aside => {
				const defaultFolded = aside.status !== "running" && aside.id !== latestId;
				const folded = foldOverrides[aside.id] ?? defaultFolded;
				const canRetryRecord =
					Boolean(aside.recordId) &&
					asides.findLast(candidate => candidate.recordId === aside.recordId)?.id === aside.id;
				return (
					<AsideCard
						key={aside.id}
						aside={aside}
						folded={folded}
						canRetryRecord={canRetryRecord}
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
						onRetrySteer={async recordId => {
							try {
								const res = await injectAside(recordId);
								if (!res.sent) {
									toast({ variant: "error", message: res.reason ?? t("btw.injectNotSent") });
								}
							} catch (cause) {
								toast({ variant: "error", title: t("btw.injectNotSent"), message: describeError(cause) });
							}
						}}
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
