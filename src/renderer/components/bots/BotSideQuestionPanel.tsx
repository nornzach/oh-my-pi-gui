import { ArrowUp, ArrowUpRight, Check, Copy, MessageCircleQuestion, Square, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import type { BotProfile } from "../../../shared/bot-protocol";
import { copyText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { useBotHostStore } from "../../stores/bot-host";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { StreamingMarkdown } from "../chat/StreamingText";
import { Button, Spinner } from "../common";
import { BotActionError, botErrorMessage } from "./BotFeedback";

export interface BotSideQuestionPanelProps {
	bot: BotProfile;
	groupId?: string | null;
	initialQuestion?: string | null;
	onClose?: () => void;
}

export function BotSideQuestionPanel({ bot, groupId, initialQuestion, onClose }: BotSideQuestionPanelProps) {
	const t = useT();
	const shiftEnterToSend = useUiStore(state => state.shiftEnterToSend);
	const aside = useBotHostStore(s => s.asideByBot[bot.id] ?? null);
	const askBotAside = useBotHostStore(s => s.askBotAside);
	const cancelBotAside = useBotHostStore(s => s.cancelBotAside);
	const clearBotAside = useBotHostStore(s => s.clearBotAside);
	const promoteAsideToChat = useBotHostStore(s => s.promoteAsideToChat);

	const [draft, setDraft] = useState(initialQuestion ?? "");
	const [submitting, setSubmitting] = useState(false);
	const [promoting, setPromoting] = useState(false);
	const [promoteError, setPromoteError] = useState<string | null>(null);
	const [copied, setCopied] = useState(false);
	const copiedTimerRef = useRef<number | null>(null);
	const mountedRef = useRef(true);
	const inputRef = useRef<HTMLTextAreaElement>(null);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			if (copiedTimerRef.current !== null) {
				window.clearTimeout(copiedTimerRef.current);
				copiedTimerRef.current = null;
			}
		};
	}, []);

	useEffect(() => {
		if (initialQuestion?.trim()) {
			setDraft(initialQuestion);
		}
	}, [initialQuestion]);

	useEffect(() => {
		void bot.id;
		void groupId;
		setPromoteError(null);
		inputRef.current?.focus();
	}, [bot.id, groupId]);

	useEffect(() => {
		void aside?.id;
		setPromoteError(null);
	}, [aside?.id]);

	const isRunning = aside?.status === "running" || submitting;
	const canPromote = Boolean(aside && aside.status !== "running" && aside.status !== "error" && aside.answer.trim());

	const handleSubmit = async (event?: FormEvent) => {
		event?.preventDefault();
		const trimmed = draft.trim();
		if (!trimmed || submitting || isRunning) return;
		setSubmitting(true);
		try {
			await askBotAside(bot.id, trimmed);
			setDraft("");
		} catch (err) {
			toast({ variant: "error", title: t("bots.actionFailed"), message: botErrorMessage(err) });
		} finally {
			setSubmitting(false);
		}
	};

	const handlePromote = async () => {
		if (!aside || promoting || !canPromote) return;
		setPromoting(true);
		setPromoteError(null);
		try {
			const res = groupId ? await promoteAsideToChat(bot.id, { groupId }) : await promoteAsideToChat(bot.id);
			if (res && res.ok === false) {
				const message = res.error || t("bots.error.generic");
				if (mountedRef.current) setPromoteError(message);
				toast({ variant: "error", title: t("bots.actionFailed"), message });
				return;
			}
			onClose?.();
		} catch (err) {
			const message = botErrorMessage(err);
			if (mountedRef.current) setPromoteError(message);
			toast({ variant: "error", title: t("bots.actionFailed"), message });
		} finally {
			if (mountedRef.current) setPromoting(false);
		}
	};

	const handleCopyAnswer = () => {
		const text = aside?.answer?.trim();
		if (!text) return;
		void copyText(text).then(ok => {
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

	return (
		<div data-bot-side-question="" className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<div className="border-b border-(--omp-border-muted) px-3.5 py-2.5">
				<div className="flex items-center gap-1.5 text-omp-xs font-semibold text-(--omp-text)">
					<MessageCircleQuestion size={14} className="shrink-0 text-(--omp-accent)" />
					<span>{t("bots.aside.title")}</span>
				</div>
				<p className="mt-1 text-omp-xxs leading-relaxed text-(--omp-muted)">{t("bots.aside.ephemeralNote")}</p>
			</div>

			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3.5 py-3">
				<BotActionError message={promoteError} onDismiss={() => setPromoteError(null)} />
				{aside ? (
					<div className="flex flex-col gap-2.5">
						<div
							data-bot-aside-question=""
							className="omp-bot-surface-subtle rounded-xl px-3 py-2 text-omp-xs text-(--omp-text)"
						>
							<div className="mb-1 text-omp-xxs font-medium text-(--omp-dim)">{t("bots.aside.youAsked")}</div>
							<div className="whitespace-pre-wrap break-words">{aside.question}</div>
						</div>

						<div
							data-bot-aside-answer=""
							className="rounded-xl border border-(--omp-border) bg-(--omp-bg-elevated) px-3 py-2.5 text-omp-xs text-(--omp-text)"
						>
							{aside.status === "running" && !aside.answer ? (
								<div className="flex items-center gap-2 text-(--omp-muted)">
									<Spinner size="sm" />
									<span>{t("bots.thinking")}</span>
								</div>
							) : aside.status === "error" ? (
								<div className="text-(--omp-error)">{aside.error || t("bots.error.generic")}</div>
							) : (
								<StreamingMarkdown
									content={aside.answer || (aside.status === "cancelled" ? t("bots.aside.cancelled") : "")}
									smoothReveal={aside.status === "running"}
								/>
							)}
						</div>

						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex items-center gap-1.5">
								{aside.status === "running" ? (
									<Button
										size="sm"
										variant="secondary"
										data-bot-aside-stop=""
										onClick={() => void cancelBotAside(bot.id)}
									>
										<Square size={11} className="mr-1" />
										{t("bots.stop")}
									</Button>
								) : (
									<Button
										size="sm"
										variant="secondary"
										data-bot-aside-promote=""
										disabled={promoting || !canPromote}
										onClick={() => void handlePromote()}
									>
										<ArrowUpRight size={12} className="mr-1" />
										{t("bots.aside.promote")}
									</Button>
								)}
								{aside.answer.trim() && (
									<Button
										size="sm"
										variant="ghost"
										data-bot-aside-copy=""
										aria-label={t("chat.copyMessage")}
										title={t("chat.copyMessage")}
										onClick={handleCopyAnswer}
									>
										{copied ? (
											<Check size={11} className="mr-1 text-(--omp-success)" />
										) : (
											<Copy size={11} className="mr-1" />
										)}
										{copied ? t("bots.mcp.copied") : t("common.copy")}
									</Button>
								)}
							</div>
							<Button
								size="sm"
								variant="ghost"
								data-bot-aside-clear=""
								onClick={() => {
									clearBotAside(bot.id);
									onClose?.();
								}}
							>
								<Trash2 size={11} className="mr-1" />
								{t("bots.aside.dismiss")}
							</Button>
						</div>
					</div>
				) : (
					<div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-omp-xs text-(--omp-dim)">
						<MessageCircleQuestion size={24} className="opacity-50" />
						<p>{t("bots.aside.emptyHint", { name: bot.name })}</p>
					</div>
				)}
			</div>

			<form
				onSubmit={e => void handleSubmit(e)}
				className="border-t border-(--omp-border-muted) bg-(--omp-bg-primary) p-3" // surface-ok: docked aside composer footer covers scrolling content
			>
				<div className="flex items-end gap-2 rounded-xl border border-(--omp-border) bg-(--omp-input-bg) px-2.5 py-2 focus-within:border-(--omp-accent)">
					<textarea
						ref={inputRef}
						rows={2}
						value={draft}
						disabled={submitting}
						data-bot-aside-input=""
						onChange={e => setDraft(e.target.value)}
						onKeyDown={e => {
							if (isImeKeyEvent(e.nativeEvent)) return;
							if (e.key !== "Enter" || e.altKey) return;
							const modEnter = (e.metaKey || e.ctrlKey) && !e.shiftKey;
							const primarySend = !e.metaKey && !e.ctrlKey && e.shiftKey === shiftEnterToSend;
							if (modEnter || primarySend) {
								e.preventDefault();
								void handleSubmit();
							}
						}}
						placeholder={t("bots.aside.placeholder", { name: bot.name })}
						className="min-h-[38px] flex-1 resize-none bg-transparent text-omp-xs text-(--omp-text) outline-none placeholder:text-(--omp-dim)"
					/>
					<button
						type="submit"
						disabled={!draft.trim() || isRunning}
						aria-label={t("bots.send")}
						className="omp-pressable flex size-7 shrink-0 items-center justify-center rounded-lg bg-(--omp-accent) text-(--omp-bg-primary) transition-opacity hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
					>
						<ArrowUp size={13} />
					</button>
				</div>
			</form>
		</div>
	);
}
