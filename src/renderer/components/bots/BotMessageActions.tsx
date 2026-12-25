import {
	Check,
	ChevronDown,
	ChevronUp,
	Copy,
	Cpu,
	Eye,
	EyeOff,
	Pencil,
	Quote,
	RotateCw,
	Search,
	Shield,
	Volume2,
	VolumeX,
	X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BotApprovalMode, BotProfile } from "../../../shared/bot-protocol";
import { copyText, cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { speakText, stopSpeaking } from "../../lib/voice";
import { useBotHostStore } from "../../stores/bot-host";
import { useModelStore } from "../../stores/model";
import { toast } from "../../stores/toast";

export interface BotMessageActionBarProps {
	content: string;
	align?: "start" | "end";
	onQuote?: () => void;
	onEdit?: () => void;
	onRetry?: () => void;
	disabled?: boolean;
}

export const BotMessageActionBar = memo(function BotMessageActionBar({
	content,
	align = "start",
	onQuote,
	onEdit,
	onRetry,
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

	if (!content && !onRetry) return null;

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
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!open) return;
		void focusNonce;
		inputRef.current?.focus();
		inputRef.current?.select?.();
	}, [open, focusNonce]);

	useEffect(() => {
		if (!open) return;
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
	}, [open, onClose]);

	if (!open) return null;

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

const APPROVAL_CYCLE: BotApprovalMode[] = ["inherit", "smart-auto", "ask", "full-auto"];

export function BotComposerQuickControls({ bot, onError }: { bot: BotProfile; onError: (message: string) => void }) {
	const t = useT();
	const availableModels = useModelStore(s => s.availableModels);
	const hostMode = useBotHostStore(s => s.hostMode);
	const connectionState = useBotHostStore(s => s.connectionState);
	const remoteModels = useBotHostStore(s => s.remoteModels);
	const remoteModelsLoaded = useBotHostStore(s => s.remoteModelsLoaded);
	const remoteModelsError = useBotHostStore(s => s.remoteModelsError);
	const loadRemoteModels = useBotHostStore(s => s.loadRemoteModels);
	const isRemoteHost = hostMode !== "local";
	const modelsLoading = isRemoteHost && connectionState === "connected" && !remoteModelsLoaded;
	const displayPrefs = useBotHostStore(s => s.displayPrefs);
	const setDisplayPrefs = useBotHostStore(s => s.setDisplayPrefs);
	const updateBot = useBotHostStore(s => s.updateBot);
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [modelFilter, setModelFilter] = useState("");
	const [highlightedIdx, setHighlightedIdx] = useState(0);
	const [saving, setSaving] = useState(false);
	const savingRef = useRef(false);
	const menuRef = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);

	const closeModelMenu = useCallback((options?: { restoreFocus?: boolean }) => {
		setModelMenuOpen(false);
		setModelFilter("");
		setHighlightedIdx(0);
		if (options?.restoreFocus) {
			triggerRef.current?.focus();
		}
	}, []);

	const prevBotIdRef = useRef(bot.id);
	useEffect(() => {
		if (prevBotIdRef.current !== bot.id) {
			prevBotIdRef.current = bot.id;
			closeModelMenu();
		}
	}, [bot.id, closeModelMenu]);

	useEffect(() => {
		if (modelMenuOpen && isRemoteHost && connectionState === "connected" && !remoteModelsLoaded) {
			void loadRemoteModels(bot.id).catch(() => undefined);
		}
	}, [bot.id, connectionState, isRemoteHost, loadRemoteModels, modelMenuOpen, remoteModelsLoaded]);

	useEffect(() => {
		if (!modelMenuOpen) return;
		searchRef.current?.focus();
		const onPointerDown = (event: PointerEvent) => {
			if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
				closeModelMenu();
			}
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (isImeKeyEvent(event) || event.defaultPrevented) return;
			if (event.key === "Escape") {
				if (document.querySelector('[role="dialog"]')) return;
				event.preventDefault();
				event.stopPropagation();
				closeModelMenu({ restoreFocus: true });
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [closeModelMenu, modelMenuOpen]);

	const filteredModels = useMemo(() => {
		const needle = modelFilter.trim().toLowerCase();
		const source = isRemoteHost ? remoteModels : availableModels;
		const seen = new Set<string>();
		const list: string[] = [];
		for (const m of source) {
			const id = m.provider ? `${m.provider}/${m.id}` : m.id;
			if (!seen.has(id)) {
				seen.add(id);
				list.push(id);
			}
		}
		if (!needle) {
			const top = list.slice(0, 40);
			const current = bot.model?.trim();
			if (current && seen.has(current) && !top.includes(current)) {
				return [current, ...top.slice(0, 39)];
			}
			return top;
		}
		return list.filter(id => id.toLowerCase().includes(needle)).slice(0, 40);
	}, [availableModels, bot.model, isRemoteHost, modelFilter, remoteModels]);

	const selectableModels = useMemo(() => ["", ...filteredModels], [filteredModels]);

	useEffect(() => {
		setHighlightedIdx(prev => (selectableModels.length === 0 ? 0 : Math.min(prev, selectableModels.length - 1)));
	}, [selectableModels.length]);

	useEffect(() => {
		if (!modelMenuOpen) return;
		const activeEl = listRef.current?.querySelector<HTMLElement>(`[data-model-option-idx="${highlightedIdx}"]`);
		activeEl?.scrollIntoView?.({ block: "nearest" });
	}, [highlightedIdx, modelMenuOpen]);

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
				: currentApproval === "smart-auto"
					? t("bots.approvalMode.smartAuto")
					: t("bots.approvalMode.inherit");

	const handleSelectModel = async (model: string) => {
		closeModelMenu({ restoreFocus: true });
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
			<div ref={menuRef} className="relative">
				<button
					ref={triggerRef}
					type="button"
					disabled={saving}
					onClick={() => {
						if (modelMenuOpen) {
							closeModelMenu();
							return;
						}
						if (isRemoteHost) {
							void loadRemoteModels(bot.id).catch(() => undefined);
						}
						setHighlightedIdx(0);
						setModelMenuOpen(true);
					}}
					title={bot.model || t("bots.modelDefault")}
					aria-haspopup="listbox"
					aria-expanded={modelMenuOpen}
					data-bot-quick-model=""
					className="omp-bot-row inline-flex max-w-[200px] items-center gap-1 px-2 py-0.5 font-medium text-(--omp-muted) hover:text-(--omp-text) disabled:opacity-50"
				>
					<Cpu size={11} className="shrink-0 text-(--omp-accent)" />
					<span className="truncate">{currentModelShort}</span>
					<ChevronDown size={11} className="shrink-0 opacity-70" />
				</button>
				{modelMenuOpen && (
					<div className="omp-bot-card omp-msg-enter absolute bottom-full left-0 z-30 mb-1.5 flex w-72 max-w-[calc(100vw-48px)] flex-col overflow-hidden bg-(--omp-bg-elevated) shadow-(--omp-shadow-lg)">
						<div className="border-b border-(--omp-border-muted) p-2">
							<input
								ref={searchRef}
								type="text"
								value={modelFilter}
								onChange={e => {
									setModelFilter(e.target.value);
									setHighlightedIdx(0);
								}}
								onKeyDown={e => {
									if (isImeKeyEvent(e.nativeEvent)) return;
									if (e.key === "ArrowDown") {
										e.preventDefault();
										setHighlightedIdx(prev => (prev + 1) % selectableModels.length);
									} else if (e.key === "ArrowUp") {
										e.preventDefault();
										setHighlightedIdx(prev => (prev - 1 + selectableModels.length) % selectableModels.length);
									} else if (e.key === "Home") {
										e.preventDefault();
										setHighlightedIdx(0);
									} else if (e.key === "End") {
										e.preventDefault();
										setHighlightedIdx(Math.max(0, selectableModels.length - 1));
									} else if (e.key === "Enter") {
										e.preventDefault();
										const chosen = selectableModels[highlightedIdx];
										if (chosen !== undefined) void handleSelectModel(chosen);
									} else if (e.key === "Escape") {
										e.preventDefault();
										e.stopPropagation();
										closeModelMenu({ restoreFocus: true });
									}
								}}
								placeholder={t("bots.quickModelSearch")}
								aria-label={t("bots.quickModelSearch")}
								className="h-7 w-full rounded-lg border border-(--omp-border-muted) bg-(--omp-input-bg) px-2 text-omp-xs text-(--omp-text) placeholder:text-(--omp-dim) focus:border-(--omp-input-focus-border) focus:outline-none"
							/>
						</div>
						<div
							ref={listRef}
							role="listbox"
							data-yields-to-dialog=""
							aria-label={t("bots.quickModelSearch")}
							className="max-h-56 overflow-y-auto p-1"
						>
							<button
								type="button"
								role="option"
								data-model-option-idx={0}
								aria-selected={!bot.model}
								onMouseEnter={() => setHighlightedIdx(0)}
								onClick={() => void handleSelectModel("")}
								className={cx(
									"omp-bot-row flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-omp-xs",
									!bot.model || highlightedIdx === 0
										? "omp-bot-row-active font-medium text-(--omp-text)"
										: "text-(--omp-text-secondary)",
								)}
							>
								<span className="truncate">{t("bots.modelDefault")}</span>
								{!bot.model && <Check size={12} className="shrink-0 text-(--omp-accent)" />}
							</button>
							{isRemoteHost && remoteModelsError && !modelsLoading ? (
								<div
									role="alert"
									className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-omp-xxs text-(--omp-error)"
								>
									<span className="min-w-0 break-words">{remoteModelsError}</span>
									{connectionState === "connected" && (
										<button
											type="button"
											onClick={() => void loadRemoteModels(bot.id).catch(() => undefined)}
											className="shrink-0 font-medium text-(--omp-accent) hover:underline"
										>
											{t("bots.retry")}
										</button>
									)}
								</div>
							) : (
								isRemoteHost &&
								remoteModels.length === 0 && (
									<div className="px-2.5 py-1.5 text-omp-xxs text-(--omp-muted)">
										{modelsLoading ? t("bots.modelsLoading") : t("bots.modelsEmpty")}
									</div>
								)
							)}
							{filteredModels.map((modelId, idx) => {
								const optionIdx = idx + 1;
								const selected = bot.model === modelId;
								const highlighted = highlightedIdx === optionIdx;
								return (
									<button
										key={modelId}
										type="button"
										role="option"
										data-model-option-idx={optionIdx}
										aria-selected={selected}
										onMouseEnter={() => setHighlightedIdx(optionIdx)}
										onClick={() => void handleSelectModel(modelId)}
										className={cx(
											"omp-bot-row flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left font-mono text-omp-xxs",
											selected || highlighted
												? "omp-bot-row-active font-medium text-(--omp-text)"
												: "text-(--omp-text-secondary)",
										)}
									>
										<span className="truncate">{modelId}</span>
										{selected && <Check size={12} className="shrink-0 text-(--omp-accent)" />}
									</button>
								);
							})}
						</div>
					</div>
				)}
			</div>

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
		</div>
	);
}
