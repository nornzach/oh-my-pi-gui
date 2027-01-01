import {
	Check,
	ChevronDown,
	ChevronUp,
	Copy,
	Cpu,
	Eye,
	EyeOff,
	GitBranch,
	MessageCircleQuestion,
	Pencil,
	Quote,
	RotateCw,
	Search,
	Shield,
	Trash2,
	Volume2,
	VolumeX,
	X,
} from "lucide-react";
import { memo, type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type { BotApprovalMode, BotProfile } from "../../../shared/bot-protocol";
import { copyText, cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { speakText, stopSpeaking } from "../../lib/voice";
import { useBotHostStore } from "../../stores/bot-host";
import { toast } from "../../stores/toast";
import { findRangesInRow, findTextSpans, paintFindHighlights } from "../chat/transcript-find";
import { ModelValueSelect } from "../settings/ModelValueSelect";
import { BotContextRing } from "./BotContextRing";
import { useBotWorkspaceActive } from "./bot-workspace-context";

export interface BotMessageActionBarProps {
	content: string;
	align?: "start" | "end";
	onQuote?: () => void;
	onEdit?: () => void;
	onRetry?: () => void;
	onBranch?: () => void;
	onDelete?: () => void;
	disabled?: boolean;
}

export const BotMessageActionBar = memo(function BotMessageActionBar({
	content,
	align = "start",
	onQuote,
	onEdit,
	onRetry,
	onBranch,
	onDelete,
	disabled = false,
}: BotMessageActionBarProps) {
	const t = useT();
	const [copied, setCopied] = useState(false);
	const [reading, setReading] = useState(false);
	const readingRef = useRef(false);
	const mountedRef = useRef(true);
	const copiedTimerRef = useRef<number | null>(null);
	const prevContentRef = useRef(content);

	useEffect(() => {
		if (prevContentRef.current !== content) {
			prevContentRef.current = content;
			if (readingRef.current) {
				readingRef.current = false;
				stopSpeaking();
				setReading(false);
			}
		}
	}, [content]);

	useEffect(
		() => () => {
			mountedRef.current = false;
			if (copiedTimerRef.current !== null) {
				window.clearTimeout(copiedTimerRef.current);
				copiedTimerRef.current = null;
			}
			if (readingRef.current) {
				readingRef.current = false;
				stopSpeaking();
			}
		},
		[],
	);

	const handleSpeak = () => {
		if (!content) return;
		if (readingRef.current) {
			readingRef.current = false;
			stopSpeaking();
			setReading(false);
			return;
		}
		readingRef.current = true;
		setReading(true);
		speakText(
			content,
			() => {
				readingRef.current = false;
				if (mountedRef.current) setReading(false);
			},
			{ interrupt: true },
		);
	};

	const handleCopy = () => {
		if (!content) return;
		void copyText(content).then(ok => {
			if (!mountedRef.current) return;
			if (!ok) {
				toast({ variant: "error", message: t("copySelector.failed") });
				return;
			}
			setCopied(true);
			if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
			copiedTimerRef.current = window.setTimeout(() => {
				copiedTimerRef.current = null;
				if (mountedRef.current) setCopied(false);
			}, 1400);
		});
	};

	if (!content && !onRetry && !onDelete) return null;

	return (
		<div
			className={cx(
				"flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100",
				align === "end" ? "justify-end" : "justify-start",
			)}
		>
			{content && (
				<button
					type="button"
					onClick={handleCopy}
					aria-label={t("chat.copyMessage")}
					title={t("chat.copyMessage")}
					className="omp-pressable flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
				>
					{copied ? <Check size={12} className="text-(--omp-success)" /> : <Copy size={12} />}
				</button>
			)}
			{content && (
				<button
					type="button"
					onClick={handleSpeak}
					aria-pressed={reading}
					aria-label={reading ? t("bots.action.stopReading") : t("bots.action.readAloud")}
					title={reading ? t("bots.action.stopReading") : t("bots.action.readAloud")}
					className={cx(
						"omp-pressable flex size-6 items-center justify-center rounded-md hover:bg-(--omp-selected-bg) hover:text-(--omp-text)",
						reading ? "text-(--omp-accent)" : "text-(--omp-dim)",
					)}
				>
					{reading ? <VolumeX size={12} /> : <Volume2 size={12} />}
				</button>
			)}
			{onQuote && content && (
				<button
					type="button"
					onClick={onQuote}
					aria-label={t("bots.action.quote")}
					title={t("bots.action.quote")}
					className="omp-pressable flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text)"
				>
					<Quote size={12} />
				</button>
			)}
			{onEdit && content && (
				<button
					type="button"
					disabled={disabled}
					onClick={onEdit}
					aria-label={t("bots.action.editResend")}
					title={t("bots.action.editResend")}
					className="omp-pressable flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
				>
					<Pencil size={12} />
				</button>
			)}
			{onBranch && (
				<button
					type="button"
					disabled={disabled}
					onClick={onBranch}
					data-bot-branch-action=""
					aria-label={t("bots.branch.fromHere")}
					title={t("bots.branch.fromHere")}
					className="omp-pressable flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
				>
					<GitBranch size={12} />
				</button>
			)}
			{onRetry && (
				<button
					type="button"
					disabled={disabled}
					onClick={onRetry}
					aria-label={t("bots.action.regenerate")}
					title={t("bots.action.regenerate")}
					className="omp-pressable flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-selected-bg) hover:text-(--omp-text) disabled:opacity-40"
				>
					<RotateCw size={12} />
				</button>
			)}
			{onDelete && (
				<button
					type="button"
					disabled={disabled}
					data-bot-message-delete=""
					onClick={onDelete}
					aria-label={t("common.delete")}
					title={t("common.delete")}
					className="omp-pressable flex size-6 items-center justify-center rounded-md text-(--omp-dim) hover:bg-(--omp-error-dim) hover:text-(--omp-error) disabled:opacity-40"
				>
					<Trash2 size={12} />
				</button>
			)}
		</div>
	);
});

export interface BotInlineFindBarProps {
	open: boolean;
	focusNonce?: number;
	query: string;
	matchCount: number;
	activeMatchIndex: number;
	onQueryChange: (next: string) => void;
	onStep: (delta: 1 | -1) => void;
	onClose: () => void;
}

function collectTextNodes(root: Node, out: Text[] = []): Text[] {
	for (let child = root.firstChild; child; child = child.nextSibling) {
		if (child.nodeType === 3) {
			out.push(child as Text);
		} else if (child.hasChildNodes()) {
			collectTextNodes(child, out);
		}
	}
	return out;
}

/** Collect DOM text Ranges matching `query` inside a bot/group message row (markdown + plain user/system prose). */
export function findBotMessageRanges(row: HTMLElement, query: string): Range[] {
	if (typeof document === "undefined" || typeof document.createRange !== "function") {
		return [];
	}
	const hasNodeFilter = typeof NodeFilter !== "undefined" && typeof document.createTreeWalker === "function";
	const ranges = hasNodeFilter ? findRangesInRow(row, query) : [];
	const selector = hasNodeFilter ? "[data-bot-find-text]" : ".markdown-body, [data-bot-find-text]";
	for (const scope of row.querySelectorAll<HTMLElement>(selector)) {
		const nodes = collectTextNodes(scope);
		for (const { start, end } of findTextSpans(
			nodes.map(node => node.data),
			query,
		)) {
			const range = document.createRange();
			if (typeof range.setStart !== "function" || typeof range.setEnd !== "function") return ranges;
			range.setStart(nodes[start.node]!, start.offset);
			range.setEnd(nodes[end.node]!, end.offset);
			ranges.push(range);
		}
	}
	return ranges;
}

/** Paint CSS Custom Highlight API inline ranges for mounted bot/group message rows. */
export function useBotTranscriptFindHighlights(options: {
	containerRef: RefObject<HTMLElement | null>;
	open: boolean;
	query: string;
	activeMessageId: string | null;
	paneKey: string;
	version: number;
}): void {
	const { containerRef, open, query, activeMessageId, paneKey, version } = options;
	useEffect(() => {
		void version;
		const trimmed = query.trim();
		const root = containerRef.current;
		if (!open || !trimmed || !root) {
			paintFindHighlights([], null, paneKey);
			return;
		}
		const all: Range[] = [];
		let current: Range | null = null;
		for (const row of root.querySelectorAll<HTMLElement>("[data-bot-message-id]")) {
			const rowRanges = findBotMessageRanges(row, trimmed);
			for (const range of rowRanges) all.push(range);
			if (
				current === null &&
				activeMessageId &&
				row.getAttribute("data-bot-message-id") === activeMessageId &&
				rowRanges.length > 0
			) {
				current = rowRanges[0]!;
			}
		}
		paintFindHighlights(all, current, paneKey);
		return () => {
			paintFindHighlights([], null, paneKey);
		};
	}, [containerRef, open, query, activeMessageId, paneKey, version]);
}

export function BotInlineFindBar({
	open,
	focusNonce = 0,
	query,
	matchCount,
	activeMatchIndex,
	onQueryChange,
	onStep,
	onClose,
}: BotInlineFindBarProps) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const effectiveOpen = workspaceActive && open;
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!effectiveOpen) return;
		void focusNonce;
		inputRef.current?.focus();
		inputRef.current?.select?.();
	}, [effectiveOpen, focusNonce]);

	useEffect(() => {
		if (!effectiveOpen) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || event.defaultPrevented) return;
			if (event.key === "Escape") {
				if (document.querySelector('[role="dialog"]')) return;
				event.preventDefault();
				event.stopPropagation();
				onClose();
			}
		};
		document.addEventListener("keydown", onKeyDown);
		return () => document.removeEventListener("keydown", onKeyDown);
	}, [effectiveOpen, onClose]);

	if (!effectiveOpen) return null;

	return (
		<div
			data-bot-find-bar=""
			className="omp-bot-card omp-msg-enter absolute top-3 right-3 z-20 flex max-w-[calc(100%-24px)] items-center gap-1.5 px-2.5 py-1.5 shadow-(--omp-shadow-md) sm:right-6"
		>
			<Search size={13} className="shrink-0 text-(--omp-dim)" />
			<input
				ref={inputRef}
				type="text"
				value={query}
				onChange={e => onQueryChange(e.target.value)}
				onKeyDown={e => {
					if (isImeKeyEvent(e.nativeEvent)) return;
					if (e.key === "Escape") {
						e.preventDefault();
						e.stopPropagation();
						onClose();
					} else if (e.key === "Enter") {
						e.preventDefault();
						onStep(e.shiftKey ? -1 : 1);
					}
				}}
				placeholder={t("bots.findInChat")}
				aria-label={t("bots.findInChat")}
				className="w-28 min-w-0 flex-1 bg-transparent text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none sm:w-44"
			/>
			{query.trim() && (
				<span className="shrink-0 px-1 text-omp-xxs tabular-nums text-(--omp-muted)">
					{matchCount > 0 ? `${activeMatchIndex + 1}/${matchCount}` : "0/0"}
				</span>
			)}
			<button
				type="button"
				disabled={matchCount === 0}
				onClick={() => onStep(-1)}
				aria-label={t("bots.findPrev")}
				title={t("bots.findPrev")}
				className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-35"
			>
				<ChevronUp size={13} />
			</button>
			<button
				type="button"
				disabled={matchCount === 0}
				onClick={() => onStep(1)}
				aria-label={t("bots.findNext")}
				title={t("bots.findNext")}
				className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-35"
			>
				<ChevronDown size={13} />
			</button>
			<button
				type="button"
				onClick={onClose}
				aria-label={t("common.close")}
				title={t("common.close")}
				className="omp-bot-row flex size-6 items-center justify-center text-(--omp-muted) hover:text-(--omp-text)"
			>
				<X size={13} />
			</button>
		</div>
	);
}

const APPROVAL_CYCLE: BotApprovalMode[] = ["inherit", "smart-auto", "executive-auto", "ask", "full-auto"];

export function BotComposerQuickControls({
	bot,
	busy = false,
	hideContextRing = false,
	onRequestReset,
	onOpenSideQuestion,
	onError,
}: {
	bot: BotProfile;
	busy?: boolean;
	hideContextRing?: boolean;
	onRequestReset?: () => void;
	onOpenSideQuestion?: () => void;
	onError: (message: string) => void;
}) {
	const t = useT();
	const workspaceActive = useBotWorkspaceActive();
	const hostMode = useBotHostStore(s => s.hostMode);
	const canAside = useBotHostStore(s => s.hostMode === "local" || s.hostCapabilities.includes("bot-aside"));
	const connectionState = useBotHostStore(s => s.connectionState);
	const remoteModels = useBotHostStore(s => s.remoteModels);
	const remoteModelsLoaded = useBotHostStore(s => s.remoteModelsLoaded);
	const remoteModelsLoading = useBotHostStore(s => s.remoteModelsLoading);
	const remoteModelsError = useBotHostStore(s => s.remoteModelsError);
	const loadRemoteModels = useBotHostStore(s => s.loadRemoteModels);
	const isRemoteHost = hostMode !== "local";
	const modelsLoading = isRemoteHost && connectionState === "connected" && !remoteModelsLoaded;
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const setDisplayPrefs = useBotHostStore(s => s.setDisplayPrefs);
	const updateBot = useBotHostStore(s => s.updateBot);
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [saving, setSaving] = useState(false);
	const savingRef = useRef(false);
	const openFetchDoneRef = useRef(false);

	useEffect(() => {
		if (!modelMenuOpen) {
			openFetchDoneRef.current = false;
			return;
		}
		if (!isRemoteHost || connectionState !== "connected") return;
		if (openFetchDoneRef.current && remoteModelsLoaded) return;
		if (remoteModelsLoading) {
			openFetchDoneRef.current = true;
			return;
		}
		openFetchDoneRef.current = true;
		void loadRemoteModels(bot.id).catch(() => undefined);
	}, [
		bot.id,
		connectionState,
		isRemoteHost,
		loadRemoteModels,
		modelMenuOpen,
		remoteModelsLoaded,
		remoteModelsLoading,
	]);

	const currentModelShort = useMemo(() => {
		const raw = bot.model?.trim();
		if (!raw) return t("bots.modelDefault");
		const slash = raw.lastIndexOf("/");
		return slash >= 0 ? raw.slice(slash + 1) : raw;
	}, [bot.model, t]);

	const currentApproval: BotApprovalMode =
		bot.approvalMode === "workspace-auto" ? "smart-auto" : (bot.approvalMode ?? "inherit");

	const approvalShortLabel =
		currentApproval === "ask"
			? t("bots.approvalMode.ask")
			: currentApproval === "full-auto"
				? t("bots.approvalMode.autoAll")
				: currentApproval === "executive-auto"
					? t("bots.approvalMode.executiveAuto")
					: currentApproval === "smart-auto"
						? t("bots.approvalMode.smartAuto")
						: t("bots.approvalMode.inherit");

	const handleSelectModel = async (model: string) => {
		if ((bot.model ?? "") === model) return;
		if (savingRef.current) return;
		savingRef.current = true;
		setSaving(true);
		try {
			await updateBot(bot.id, { model });
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		} finally {
			savingRef.current = false;
			setSaving(false);
		}
	};

	const handleCycleApproval = async () => {
		if (savingRef.current) return;
		const idx = APPROVAL_CYCLE.indexOf(currentApproval);
		const next = APPROVAL_CYCLE[(idx + 1) % APPROVAL_CYCLE.length]!;
		savingRef.current = true;
		setSaving(true);
		try {
			await updateBot(bot.id, { approvalMode: next });
		} catch (err) {
			onError(err instanceof Error ? err.message : String(err));
		} finally {
			savingRef.current = false;
			setSaving(false);
		}
	};

	return (
		<div className="flex flex-wrap items-center gap-1 border-t border-(--omp-border-muted)/55 px-2.5 py-1.5 text-omp-xxs">
			<ModelValueSelect
				key={bot.id}
				allowCustom={false}
				candidates={isRemoteHost ? remoteModels : undefined}
				candidatesError={isRemoteHost && !modelsLoading ? remoteModelsError : null}
				candidatesLoading={modelsLoading}
				defaultOptionLabel={t("bots.modelDefault")}
				disabled={saving || !workspaceActive}
				emptyLabel={isRemoteHost ? t("bots.modelsEmpty") : undefined}
				kind="model"
				loadingLabel={isRemoteHost ? t("bots.modelsLoading") : undefined}
				onCommit={next => void handleSelectModel(next)}
				onOpenChange={setModelMenuOpen}
				onRefreshCandidates={
					isRemoteHost && connectionState === "connected"
						? () => void loadRemoteModels(bot.id, { refresh: true }).catch(() => undefined)
						: undefined
				}
				onRetryCandidates={
					isRemoteHost && connectionState === "connected"
						? () => void loadRemoteModels(bot.id).catch(() => undefined)
						: undefined
				}
				refreshingCandidates={isRemoteHost ? remoteModelsLoading : false}
				searchPlaceholder={t("bots.quickModelSearch")}
				size="inline"
				title={bot.model || t("bots.modelDefault")}
				triggerClassName="omp-bot-row max-w-[200px] px-2 py-0.5 font-medium text-(--omp-muted) hover:text-(--omp-text)"
				triggerContent={
					<>
						<Cpu size={11} className="shrink-0 text-(--omp-accent)" />
						<span className="truncate">{currentModelShort}</span>
					</>
				}
				triggerProps={{ "data-bot-quick-model": "" }}
				value={bot.model ?? ""}
			/>

			<button
				type="button"
				disabled={saving}
				onClick={() => void handleCycleApproval()}
				title={t("bots.approvalMode")}
				className="omp-bot-row inline-flex items-center gap-1 px-2 py-0.5 text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
			>
				<Shield size={11} className="shrink-0" />
				<span className="truncate">{approvalShortLabel}</span>
			</button>

			<button
				type="button"
				aria-pressed={displayPrefs.showToolSteps}
				onClick={() => setDisplayPrefs({ showToolSteps: !displayPrefs.showToolSteps })}
				title={t("bots.settings.showToolSteps")}
				className={cx(
					"omp-bot-row ml-auto inline-flex items-center gap-1 px-2 py-0.5",
					displayPrefs.showToolSteps ? "text-(--omp-accent)" : "text-(--omp-dim) hover:text-(--omp-text)",
				)}
			>
				{displayPrefs.showToolSteps ? <Eye size={11} /> : <EyeOff size={11} />}
				<span className="hidden sm:inline">{t("bots.display.stepsShort")}</span>
			</button>

			{canAside && onOpenSideQuestion && (
				<button
					type="button"
					data-bot-open-aside=""
					onClick={onOpenSideQuestion}
					title={t("bots.aside.triggerHint")}
					aria-label={t("bots.aside.title")}
					className="omp-bot-row inline-flex items-center gap-1 px-2 py-0.5 text-(--omp-dim) hover:text-(--omp-text)"
				>
					<MessageCircleQuestion size={11} className="shrink-0" />
					<span className="hidden sm:inline">/btw</span>
				</button>
			)}

			{!hideContextRing && (
				<BotContextRing botId={bot.id} busy={busy} onRequestReset={onRequestReset} onError={onError} />
			)}
		</div>
	);
}
