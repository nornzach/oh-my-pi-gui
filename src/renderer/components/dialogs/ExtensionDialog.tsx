/**
 * Extension UI dispatcher: renders the oldest pending extension_ui_request
 * as the right surface (select / confirm / input / editor / open_url),
 * routes tool-approval selects to ApprovalDialog, turns `notify` into a
 * toast, and enforces request timeouts with a visible countdown.
 *
 * `setStatus` / `setWidget` are captured by the extension-ui store and
 * shown in the owning session's activity view.
 * `setTitle` / `set_editor_text` / `cancel` are consumed by the store /
 * event router and never render here; if one slips into the queue it is
 * dropped silently.
 */

import {
	AlertTriangle,
	Bot,
	Bug,
	Check,
	Clock,
	Code2,
	Copy,
	ExternalLink,
	Eye,
	EyeOff,
	FileText,
	Flame,
	Folder,
	Gauge,
	GitBranch,
	Globe,
	Info,
	Link,
	Lock,
	type LucideIcon,
	Pencil,
	RefreshCw,
	Search,
	Settings,
	Shield,
	Sparkles,
	Tag,
	Terminal,
	Trash2,
	Wrench,
	Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { type ApprovalSelect, isApprovalRequest } from "../../../shared/approval-prompt";
import type { ExtensionAskDialogResult, ExtensionUIRequest, SearchSelectItem } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { MarkdownRenderer } from "../../lib/markdown";
import { createTabRpc, focusedTabRpc } from "../../lib/tab-rpc";
import {
	commandForExtensionRequest,
	forgetFormDraft,
	type QueuedExtensionUIRequest,
	removeExtensionRequest,
	useAllPendingRequests,
	useExtensionUiStore,
} from "../../stores/extension-ui";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, Input, Modal, Spinner } from "../common";
import { ApprovalDialog } from "./ApprovalDialog";
import { ChoiceRow, CustomAnswerInput, FormDialog } from "./FormDialog";

/** The `open_url` request a sign-in prompt says it belongs to. */
function signInOwner(request: ExtensionUIRequest): string | undefined {
	return request.method === "input" ? (request.authCodeFor ?? request.loginPromptFor) : undefined;
}

/** A sign-in prompt shown inside its browser dialog rather than on its own. */
function belongsToOpenUrl(request: ExtensionUIRequest, pending: ExtensionUIRequest[]): boolean {
	const owner = signInOwner(request);
	return owner !== undefined && pending.some(other => other.id === owner && other.method === "open_url");
}

/** Requests handled elsewhere (store/router) — never rendered as dialogs. */
const NON_DIALOG_METHODS = new Set([
	"notify",
	"setStatus",
	"setWidget",
	"setTitle",
	"setWorkingMessage",
	"setPanel",
	"set_editor_text",
	"cancel",
]);

const MAX_TIMEOUT_DELAY_MS = 2_147_483_647;
const fallbackReceivedAt = new WeakMap<ExtensionUIRequest, number>();
const settledRequests = new WeakSet<ExtensionUIRequest>();
let latestPendingRequests: readonly QueuedExtensionUIRequest[] = [];

export function requestTimeoutMs(request: ExtensionUIRequest | null | undefined): number | undefined {
	if (!request) return undefined;
	switch (request.method) {
		case "select":
		case "confirm":
		case "input":
		case "askDialog":
		case "ask":
		case "form":
		case "searchSelect":
			return typeof request.timeout === "number" && Number.isFinite(request.timeout) ? request.timeout : undefined;
		default:
			return undefined;
	}
}

/**
 * Receipt timestamp for a pending request: prefers the store-stamped `receivedAt`
 * and falls back to a stable per-request-object timestamp so unmount/remount
 * cycles (e.g. switching tabs away and back) never reset the countdown.
 */
export function requestReceivedAt(request: QueuedExtensionUIRequest): number {
	if (typeof request.receivedAt === "number" && Number.isFinite(request.receivedAt)) {
		return request.receivedAt;
	}
	let at = fallbackReceivedAt.get(request);
	if (at === undefined) {
		at = Date.now();
		fallbackReceivedAt.set(request, at);
	}
	return at;
}

export function useCountdown(request: QueuedExtensionUIRequest | null): number | null {
	const timeout = requestTimeoutMs(request);
	const [, setTick] = useState(0);

	useEffect(() => {
		if (timeout === undefined) return;
		const timer = setInterval(() => setTick(v => v + 1), 200);
		return () => clearInterval(timer);
	}, [timeout]);

	if (!request || timeout === undefined) return null;
	const startedAt = requestReceivedAt(request);
	return Math.max(0, startedAt + timeout - Date.now());
}

export function TimeoutFooter({ remaining }: { remaining: number | null }) {
	const t = useT();
	if (remaining === null) return null;
	return (
		<span className="text-omp-xs tabular-nums text-(--omp-dim)">
			{t("extDialog.autoDismiss", { seconds: Math.ceil(remaining / 1000) })}
		</span>
	);
}

/** Maps Core `ExtensionUISelectOption.icon` symbolic names to Lucide icons. */
const SELECT_OPTION_ICONS: Record<string, LucideIcon> = {
	alert: AlertTriangle,
	bot: Bot,
	bug: Bug,
	check: Check,
	clock: Clock,
	code: Code2,
	copy: Copy,
	eye: Eye,
	"eye-off": EyeOff,
	file: FileText,
	flame: Flame,
	folder: Folder,
	gauge: Gauge,
	"git-branch": GitBranch,
	globe: Globe,
	info: Info,
	link: Link,
	lock: Lock,
	pen: Pencil,
	pencil: Pencil,
	refresh: RefreshCw,
	search: Search,
	settings: Settings,
	shield: Shield,
	sparkles: Sparkles,
	tag: Tag,
	terminal: Terminal,
	trash: Trash2,
	warning: AlertTriangle,
	wrench: Wrench,
	zap: Zap,
};

const ASCII_ICON_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/i;

function SelectOptionIcon({ icon }: { icon: string | undefined }) {
	if (!icon) return null;
	const trimmed = icon.trim();
	if (!trimmed) return null;
	const Icon = SELECT_OPTION_ICONS[trimmed.toLowerCase()];
	if (Icon) {
		return <Icon aria-hidden="true" className="shrink-0 text-(--omp-dim)" size={13} />;
	}
	// Core contract: unknown symbolic icon names are omitted rather than printed as English tokens.
	if (ASCII_ICON_NAME_RE.test(trimmed)) return null;
	return (
		<span aria-hidden="true" className="shrink-0 text-omp-sm text-(--omp-dim)">
			{trimmed}
		</span>
	);
}

function SelectDialog({
	request,
	remaining,
	onValue,
	onCancel,
}: {
	request: Extract<ExtensionUIRequest, { method: "select" }>;
	remaining: number | null;
	onValue: (value: string) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const newlineIdx = request.title.indexOf("\n");
	const heading = newlineIdx === -1 ? request.title : request.title.slice(0, newlineIdx).trim();
	const body = newlineIdx === -1 ? "" : request.title.slice(newlineIdx + 1).trim();
	return (
		<Modal initialFocus="panel" onClose={onCancel} open size={body ? "md" : "sm"} title={heading || request.title}>
			{body && (
				<p className="mb-3 max-h-60 overflow-y-auto text-omp-xs leading-relaxed break-words whitespace-pre-wrap text-(--omp-muted)">
					{body}
				</p>
			)}
			<div className="space-y-1">
				{request.options.map((option, index) => (
					<button
						className="flex w-full items-center gap-2 rounded-md border border-(--omp-border-muted) px-3 py-2 text-left text-omp-xs text-(--omp-text) transition-colors hover:border-(--omp-border-accent) hover:bg-(--omp-selected-bg) focus-visible:outline-2 focus-visible:outline-(--omp-border-accent)"
						key={`${index}:${option}`}
						onClick={() => onValue(option)}
						type="button"
					>
						<span className="w-4 shrink-0 text-omp-xs text-(--omp-dim)">{index + 1}</span>
						<SelectOptionIcon icon={request.optionDetails?.[index]?.icon} />
						<span className="min-w-0 break-words">
							<span className="block">{option}</span>
							{request.optionDetails?.[index]?.description && (
								<span className="mt-1 block text-omp-xs whitespace-pre-wrap text-(--omp-muted)">
									{request.optionDetails[index].description}
								</span>
							)}
						</span>
					</button>
				))}
				<div className="flex items-center justify-between pt-2">
					<TimeoutFooter remaining={remaining} />
					<Button onClick={onCancel} size="sm" variant="ghost">
						{t("common.cancel")}
					</Button>
				</div>
			</div>
		</Modal>
	);
}

function ConfirmDialog({
	request,
	remaining,
	onConfirm,
	onCancel,
}: {
	request: Extract<ExtensionUIRequest, { method: "confirm" }>;
	remaining: number | null;
	onConfirm: (confirmed: boolean) => void;
	onCancel: () => void;
}) {
	const t = useT();
	return (
		<Modal initialFocus="panel" onClose={onCancel} open size="sm" title={request.title}>
			<p className="text-omp-xs leading-relaxed break-words whitespace-pre-wrap text-(--omp-muted)">
				{request.message}
			</p>
			<div className="mt-4 flex items-center justify-between gap-2">
				<TimeoutFooter remaining={remaining} />
				<div className="flex gap-2">
					<Button onClick={() => onConfirm(false)} size="sm" variant="ghost">
						{t("approval.deny")}
					</Button>
					<Button onClick={() => onConfirm(true)} size="sm" variant="primary">
						{t("approval.approve")}
					</Button>
				</div>
			</div>
		</Modal>
	);
}

function SearchSelectDialog({
	request,
	remaining,
	onValue,
	onCancel,
}: {
	request: Extract<ExtensionUIRequest, { method: "searchSelect" }>;
	remaining: number | null;
	onValue: (value: string) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const [query, setQuery] = useState("");
	const [direct, setDirect] = useState<SearchSelectItem[]>([]);
	const [items, setItems] = useState<SearchSelectItem[]>([]);
	const [nextCursor, setNextCursor] = useState<string | undefined>(undefined);
	const [loading, setLoading] = useState(true);
	const [loadingMore, setLoadingMore] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [selectedIndex, setSelectedIndex] = useState(0);
	const seqRef = useRef(0);
	const firstQueryRef = useRef(true);
	const listRef = useRef<HTMLDivElement>(null);

	const rpc = useMemo(() => {
		const ownerCommand = commandForExtensionRequest(request.id);
		return ownerCommand ? createTabRpc(ownerCommand) : focusedTabRpc();
	}, [request.id]);

	useEffect(() => {
		const seq = ++seqRef.current;
		const delay = firstQueryRef.current ? 0 : (request.debounceMs ?? 120);
		firstQueryRef.current = false;
		setLoading(true);
		setLoadingMore(false);
		setNextCursor(undefined);
		setError(null);
		const timer = setTimeout(() => {
			void rpc
				.searchSelectQuery(request.id, query)
				.then(res => {
					if (seqRef.current !== seq) return;
					const data = res.data as
						| { direct?: SearchSelectItem[]; items?: SearchSelectItem[]; next?: string }
						| undefined;
					if (!res.success || !data) {
						setError((!res.success ? res.error : undefined) ?? t("extDialog.searchSelect.failed"));
						setDirect([]);
						setItems([]);
						setNextCursor(undefined);
						return;
					}
					setDirect(data.direct ?? []);
					setItems(data.items ?? []);
					setNextCursor(data.next);
					setSelectedIndex(0);
				})
				.catch((err: unknown) => {
					if (seqRef.current !== seq) return;
					setError(err instanceof Error ? err.message : t("extDialog.searchSelect.failed"));
					setDirect([]);
					setItems([]);
					setNextCursor(undefined);
				})
				.finally(() => {
					if (seqRef.current === seq) setLoading(false);
				});
		}, delay);
		return () => {
			clearTimeout(timer);
			seqRef.current++;
		};
	}, [query, request.debounceMs, request.id, rpc, t]);

	const allChoices = useMemo(() => [...direct, ...items], [direct, items]);
	const safeSelectedIndex = allChoices.length > 0 ? Math.min(selectedIndex, allChoices.length - 1) : -1;

	useEffect(() => {
		if (safeSelectedIndex < 0) return;
		listRef.current
			?.querySelector(`[data-search-select-index="${safeSelectedIndex}"]`)
			?.scrollIntoView?.({ block: "nearest" });
	}, [safeSelectedIndex]);

	const handleLoadMore = async () => {
		if (!nextCursor || loading || loadingMore) return;
		const seq = seqRef.current;
		setLoadingMore(true);
		try {
			const res = await rpc.searchSelectQuery(request.id, query, nextCursor);
			if (seqRef.current !== seq) return;
			const data = res.data as { items?: SearchSelectItem[]; next?: string } | undefined;
			if (!res.success || !data) {
				setError((!res.success ? res.error : undefined) ?? t("extDialog.searchSelect.failed"));
				return;
			}
			const incoming = data.items ?? [];
			setItems(prev => {
				const existingIds = new Set(prev.map(item => item.id));
				return [...prev, ...incoming.filter(item => !existingIds.has(item.id))];
			});
			setNextCursor(data.next);
		} catch (err: unknown) {
			if (seqRef.current === seq) {
				setError(err instanceof Error ? err.message : t("extDialog.searchSelect.failed"));
			}
		} finally {
			if (seqRef.current === seq) setLoadingMore(false);
		}
	};

	const renderOption = (item: SearchSelectItem, flatIndex: number) => {
		const active = flatIndex === safeSelectedIndex;
		return (
			<button
				data-search-select-index={flatIndex}
				key={item.id}
				type="button"
				onMouseEnter={() => setSelectedIndex(flatIndex)}
				onClick={() => onValue(item.id)}
				className={`flex w-full flex-col gap-0.5 rounded-md border px-3 py-2 text-left text-omp-xs transition-colors ${
					active
						? "border-(--omp-border-accent) bg-(--omp-selected-bg) text-(--omp-text)"
						: "border-(--omp-border-muted) text-(--omp-text) hover:border-(--omp-border-accent) hover:bg-(--omp-selected-bg)"
				}`}
			>
				<div className="flex items-center justify-between gap-2">
					<span className="min-w-0 truncate font-medium">{item.label}</span>
					{item.hint && <span className="shrink-0 font-mono text-omp-2xs text-(--omp-dim)">{item.hint}</span>}
				</div>
				{item.description && (
					<span className="block whitespace-pre-wrap text-omp-xs text-(--omp-muted)">{item.description}</span>
				)}
			</button>
		);
	};

	return (
		<Modal onClose={onCancel} open size="md" title={request.title}>
			<div
				className="flex flex-col gap-2.5"
				onKeyDown={event => {
					if (isImeKeyEvent(event)) return;
					if (event.key === "ArrowDown") {
						event.preventDefault();
						if (allChoices.length > 0) setSelectedIndex(i => (i + 1) % allChoices.length);
					} else if (event.key === "ArrowUp") {
						event.preventDefault();
						if (allChoices.length > 0) setSelectedIndex(i => (i - 1 + allChoices.length) % allChoices.length);
					} else if (event.key === "Enter") {
						if (!(event.target instanceof HTMLInputElement) || loading) return;
						const choice = safeSelectedIndex >= 0 ? allChoices[safeSelectedIndex] : undefined;
						if (choice) {
							event.preventDefault();
							onValue(choice.id);
						}
					}
				}}
			>
				<div className="relative flex items-center">
					<Search size={13} aria-hidden className="pointer-events-none absolute left-2.5 text-(--omp-dim)" />
					<Input
						autoFocus
						className="pl-8"
						onChange={event => setQuery(event.target.value)}
						placeholder={request.placeholder ?? t("extDialog.searchSelect.placeholder")}
						value={query}
					/>
					{loading && <Spinner className="absolute right-2.5" size="sm" />}
				</div>
				{error && <div className="text-omp-xs text-(--omp-error)">{error}</div>}
				<div className="max-h-72 space-y-1.5 overflow-y-auto pr-0.5" ref={listRef}>
					{direct.length > 0 && (
						<div className="space-y-1">
							<div className="px-1 text-omp-2xs font-semibold uppercase tracking-wide text-(--omp-dim)">
								{t("extDialog.searchSelect.directMatch")}
							</div>
							{direct.map((item, idx) => renderOption(item, idx))}
						</div>
					)}
					{items.length > 0 && (
						<div className="space-y-1">
							{direct.length > 0 && (
								<div className="px-1 pt-1 text-omp-2xs font-semibold uppercase tracking-wide text-(--omp-dim)">
									{t("extDialog.searchSelect.results")}
								</div>
							)}
							{items.map((item, idx) => renderOption(item, direct.length + idx))}
						</div>
					)}
					{!loading && !error && allChoices.length === 0 && (
						<div className="py-6 text-center text-omp-xs text-(--omp-dim)">
							{t("extDialog.searchSelect.empty")}
						</div>
					)}
					{nextCursor && (
						<div className="pt-1 text-center">
							<Button
								disabled={loading || loadingMore}
								onClick={() => void handleLoadMore()}
								size="sm"
								variant="ghost"
							>
								{loadingMore ? t("common.loading") : t("extDialog.searchSelect.loadMore")}
							</Button>
						</div>
					)}
				</div>
				<div className="flex items-center justify-between pt-1">
					<TimeoutFooter remaining={remaining} />
					<Button onClick={onCancel} size="sm" variant="ghost">
						{t("common.cancel")}
					</Button>
				</div>
			</div>
		</Modal>
	);
}

function InputDialog({
	request,
	remaining,
	onValue,
	onCancel,
}: {
	request: Extract<ExtensionUIRequest, { method: "input" }>;
	remaining: number | null;
	onValue: (value: string) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const [value, setValue] = useState("");
	const [revealed, setRevealed] = useState(false);
	const isSecret = request.secret === true;
	return (
		<Modal onClose={onCancel} open size="sm" title={request.title}>
			<form
				className="space-y-3"
				onSubmit={event => {
					event.preventDefault();
					onValue(value);
				}}
			>
				<div className="relative">
					<Input
						autoComplete={isSecret ? "off" : undefined}
						autoFocus
						className={isSecret ? "pr-8" : undefined}
						onChange={event => setValue(event.target.value)}
						placeholder={request.placeholder}
						spellCheck={isSecret ? false : undefined}
						type={isSecret && !revealed ? "password" : "text"}
						value={value}
					/>
					{isSecret && (
						<button
							aria-label={revealed ? t("common.hideValue") : t("common.revealValue")}
							className="absolute right-2 top-1/2 -translate-y-1/2 text-(--omp-dim) transition-colors hover:text-(--omp-text)"
							onClick={() => setRevealed(prev => !prev)}
							type="button"
						>
							{revealed ? <EyeOff size={13} /> : <Eye size={13} />}
						</button>
					)}
				</div>
				<div className="flex items-center justify-between gap-2">
					<TimeoutFooter remaining={remaining} />
					<div className="flex gap-2">
						<Button onClick={onCancel} size="sm" type="button" variant="ghost">
							{t("common.cancel")}
						</Button>
						<Button size="sm" type="submit" variant="primary">
							{t("extDialog.submit")}
						</Button>
					</div>
				</div>
			</form>
		</Modal>
	);
}

interface AskAnswerState {
	selected: Set<string>;
	custom: string;
	note: string;
}

/**
 * Multi-question ask dialog: each question renders its options as checkboxes
 * (multi) or radio rows (single), plus an optional custom-answer input and an
 * optional note input. Single-select mirrors the TUI: picking an option
 * replaces the custom answer, typing one clears the option selection.
 */
export function AskQuestionsBody({
	request,
	remaining,
	onSubmit,
	onCancel,
}: {
	request: Extract<ExtensionUIRequest, { method: "askDialog" | "ask" }>;
	remaining: number | null;
	onSubmit: (result: ExtensionAskDialogResult) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const [answers, setAnswers] = useState<AskAnswerState[]>(() =>
		request.questions.map(() => ({ selected: new Set<string>(), custom: "", note: "" })),
	);

	const toggleOption = (questionIndex: number, label: string) => {
		setAnswers(prev =>
			prev.map((answer, index) => {
				if (index !== questionIndex) return answer;
				if (request.questions[questionIndex]?.multi) {
					const selected = new Set(answer.selected);
					if (selected.has(label)) selected.delete(label);
					else selected.add(label);
					return { ...answer, selected };
				}
				// Single-select: picking an option replaces any custom answer.
				return { ...answer, selected: new Set([label]), custom: "" };
			}),
		);
	};

	const setCustom = (questionIndex: number, custom: string) => {
		setAnswers(prev =>
			prev.map((answer, index) => {
				if (index !== questionIndex) return answer;
				// Single-select: typing a custom answer clears the option selection.
				if (!request.questions[questionIndex]?.multi && custom.trim() !== "") {
					return { ...answer, custom, selected: new Set<string>() };
				}
				return { ...answer, custom };
			}),
		);
	};

	const setNote = (questionIndex: number, note: string) => {
		setAnswers(prev => prev.map((answer, index) => (index === questionIndex ? { ...answer, note } : answer)));
	};

	const unansweredCount = request.questions.reduce((count, _question, index) => {
		const answer = answers[index];
		return answer && answer.selected.size === 0 && answer.custom.trim() === "" ? count + 1 : count;
	}, 0);

	const submit = () => {
		onSubmit({
			kind: "submit",
			results: request.questions.map((question, index) => {
				const answer = answers[index];
				const custom = answer?.custom.trim() ?? "";
				const note = answer?.note.trim() ?? "";
				return {
					id: question.id,
					question: question.question,
					options: question.options.map(option => option.label),
					multi: question.multi ?? false,
					selectedOptions: question.options
						.map(option => option.label)
						.filter(label => answer?.selected.has(label)),
					...(custom !== "" ? { customInput: answer?.custom ?? "" } : {}),
					...(note !== "" ? { note: answer?.note ?? "" } : {}),
				};
			}),
		});
	};

	return (
		<form
			className="space-y-5"
			onSubmit={event => {
				event.preventDefault();
				submit();
			}}
		>
			{request.questions.map((question, questionIndex) => {
				const answer = answers[questionIndex];
				return (
					<div className="space-y-2" key={question.id}>
						{question.header && (
							<div className="text-omp-xxs font-medium text-(--omp-dim)">{question.header}</div>
						)}
						<p className="text-omp-xs leading-relaxed font-medium break-words whitespace-pre-wrap text-(--omp-text)">
							{request.questions.length > 1 ? `${questionIndex + 1}. ` : ""}
							{question.question}
						</p>
						<div className="space-y-1">
							{question.options.map((option, optionIndex) => {
								const checked = answer?.selected.has(option.label) ?? false;
								return (
									<ChoiceRow
										checked={checked}
										copyLabel={[option.label, option.description].filter(Boolean).join("\n")}
										key={option.label}
										multi={question.multi ?? false}
										onClick={() => toggleOption(questionIndex, option.label)}
									>
										<span className="flex items-center gap-1.5 text-omp-xs text-(--omp-text)">
											<span className="min-w-0 break-words">{option.label}</span>
											{question.recommended === optionIndex && (
												<span className="shrink-0 rounded border border-(--omp-border-accent) px-1 py-px text-omp-xxs font-medium text-(--omp-accent)">
													{t("extDialog.ask.recommended")}
												</span>
											)}
										</span>
										{option.description && (
											<span className="mt-0.5 block text-omp-xs leading-snug break-words text-(--omp-dim)">
												{option.description}
											</span>
										)}
									</ChoiceRow>
								);
							})}
						</div>
						{question.options
							.filter(option => answer?.selected.has(option.label) && option.preview)
							.map(option => (
								<div
									className="rounded-md border border-(--omp-border-muted) bg-(--omp-code-bg) px-2.5 py-2 text-omp-sm"
									key={`preview:${option.label}`}
								>
									<MarkdownRenderer content={option.preview!} />
								</div>
							))}
						<CustomAnswerInput onChange={value => setCustom(questionIndex, value)} value={answer?.custom ?? ""} />
						<Input
							onChange={event => setNote(questionIndex, event.target.value)}
							placeholder={t("extDialog.ask.notePlaceholder")}
							value={answer?.note ?? ""}
						/>
					</div>
				);
			})}
			<div className="flex items-center justify-between gap-2 border-t border-(--omp-border-muted) pt-3">
				<div className="flex items-center gap-2">
					<TimeoutFooter remaining={remaining} />
					{unansweredCount > 0 && (
						<span className="text-omp-xs text-(--omp-warning)">
							{t("extDialog.ask.unanswered", { count: unansweredCount })}
						</span>
					)}
				</div>
				<div className="flex gap-2">
					<Button onClick={onCancel} size="sm" type="button" variant="ghost">
						{t("common.cancel")}
					</Button>
					<Button onClick={() => onSubmit({ kind: "chat" })} size="sm" type="button" variant="secondary">
						{t("extDialog.ask.chat")}
					</Button>
					<Button size="sm" type="submit" variant="primary">
						{t("extDialog.submit")}
					</Button>
				</div>
			</div>
		</form>
	);
}

function AskDialog(props: {
	request: Extract<ExtensionUIRequest, { method: "askDialog" | "ask" }>;
	remaining: number | null;
	onSubmit: (result: ExtensionAskDialogResult) => void;
	onCancel: () => void;
}) {
	const t = useT();
	return (
		<Modal onClose={props.onCancel} open size="lg" title={t("extDialog.ask.title")}>
			<AskQuestionsBody {...props} />
		</Modal>
	);
}

function looksLikeJson(text: string): boolean {
	const trimmed = text.trim();
	return (trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"));
}

function EditorDialog({
	request,
	onValue,
	onCancel,
}: {
	request: Extract<ExtensionUIRequest, { method: "editor" }>;
	onValue: (value: string) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const hostRef = useRef<HTMLDivElement>(null);
	const valueRef = useRef(request.prefill ?? "");

	useEffect(() => {
		const host = hostRef.current;
		if (!host) return;
		// The editor view is rebuilt per request — resync the submit ref so text
		// left over from a previous request can't leak into this one's value.
		valueRef.current = request.prefill ?? "";
		let cancelled = false;
		let view: { destroy(): void } | null = null;
		void Promise.all([import("@codemirror/view"), import("@codemirror/lang-json")]).then(
			([{ EditorView }, { json }]) => {
				if (cancelled) return;
				const created = new EditorView({
					doc: request.prefill ?? "",
					extensions: [
						EditorView.lineWrapping,
						...(looksLikeJson(request.prefill ?? "") ? [json()] : []),
						EditorView.theme({
							"&": {
								backgroundColor: "var(--omp-code-bg)",
								color: "var(--omp-text)",
								fontSize: "var(--text-omp-xs)",
								height: "100%",
							},
							"&.cm-focused": { outline: "none" },
							".cm-content": { fontFamily: "var(--font-mono, monospace)", padding: "8px 0" },
							".cm-line": { padding: "0 10px" },
							".cm-cursor": { borderLeftColor: "var(--omp-accent)" },
							".cm-selectionBackground": { backgroundColor: "var(--omp-selected-bg) !important" },
							".cm-gutters": {
								backgroundColor: "transparent",
								borderRight: "1px solid var(--omp-border-muted)",
								color: "var(--omp-dim)",
							},
						}),
						EditorView.updateListener.of(update => {
							if (update.docChanged) valueRef.current = update.state.doc.toString();
						}),
					],
					parent: host,
				});
				view = created;
				created.focus();
			},
		);
		return () => {
			cancelled = true;
			view?.destroy();
		};
	}, [request.prefill]);

	return (
		<Modal bodyClassName="p-0" onClose={onCancel} open size="lg" title={request.title}>
			<div className="flex h-[55vh] flex-col">
				<div className="min-h-0 flex-1 overflow-hidden border-b border-(--omp-border-muted)" ref={hostRef} />
				<div className="flex items-center justify-end gap-2 p-3">
					<Button onClick={onCancel} size="sm" variant="ghost">
						{t("common.cancel")}
					</Button>
					<Button onClick={() => onValue(valueRef.current)} size="sm" variant="primary">
						{t("extDialog.submit")}
					</Button>
				</div>
			</div>
		</Modal>
	);
}

type CodePrompt = Extract<ExtensionUIRequest, { method: "input" }>;

type ExtensionResponse =
	| { value: string }
	| { confirmed: boolean }
	| { askDialog: ExtensionAskDialogResult }
	| { answers: Array<{ id: string; selectedOptions: string[]; customInput?: string }> }
	| { formData: Record<string, string | string[] | boolean> }
	| { declined: true }
	| { cancelled: true; timedOut?: boolean };

export function answerExtensionRequest(id: string, response: ExtensionResponse): void {
	for (const req of latestPendingRequests) {
		if (req.id === id) settledRequests.add(req);
	}
	window.omp.ui.respondExtensionUi({ type: "extension_ui_response", id, ...response });
	removeExtensionRequest(id);
}

/** Auto-cancel a timed-out request at most once per queued request object. */
export function expireExtensionRequest(request: QueuedExtensionUIRequest): void {
	if (settledRequests.has(request)) return;
	settledRequests.add(request);
	if (request.method === "form") forgetFormDraft(request.id);
	answerExtensionRequest(request.id, { cancelled: true, timedOut: true });
}

/**
 * The browser step of a sign-in. It stays up while the agent waits for the
 * browser and closes when the sign-in ends; the agent sends the close. When
 * the sign-in also accepts a pasted code, the agent's paste prompt
 * (`authCodeFor`) shows here as an optional field instead of as a second
 * dialog, for a browser that cannot reach this machine. A prompt the sign-in
 * is waiting on (`loginPromptFor`, such as an API key) shows here too, open
 * and masked: the page only helps the user find the answer.
 */
function OpenUrlDialog({
	request,
	codePrompt,
	onCode,
	onCancel,
}: {
	request: Extract<ExtensionUIRequest, { method: "open_url" }>;
	codePrompt: CodePrompt | undefined;
	onCode: (prompt: CodePrompt, value: string) => void;
	onCancel: () => void;
}) {
	const t = useT();
	const [opened, setOpened] = useState(false);
	const [pasting, setPasting] = useState(false);
	const [code, setCode] = useState("");
	const [revealed, setRevealed] = useState(false);
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	// The prompt last answered; a new paste prompt after it means the agent could not use that value.
	const [answered, setAnswered] = useState<CodePrompt | null>(null);
	const target = request.launchUrl ?? request.url;
	const safeExternal = /^https?:\/\//i.test(target);
	const checking = answered !== null && (!codePrompt || codePrompt.id === answered.id);
	// Falls back to the answered prompt so the dialog keeps its shape while that answer is checked.
	const prompt = codePrompt ?? answered;
	const loginPrompt = prompt?.loginPromptFor ? prompt : undefined;
	const masked = Boolean(loginPrompt || prompt?.secret);
	const retry = !loginPrompt && answered !== null && codePrompt !== undefined && codePrompt.id !== answered.id;
	const fieldLabel = loginPrompt ? loginPrompt.title : t("extDialog.openUrl.pastePlaceholder");
	const submitLabel = loginPrompt ? t("extDialog.openUrl.promptSubmit") : t("extDialog.openUrl.pasteSubmit");

	return (
		<Modal
			onClose={onCancel}
			open
			size="sm"
			title={loginPrompt ? t("extDialog.openUrl.signInTitle") : t("extDialog.openUrl.title")}
		>
			<div className="space-y-3">
				{request.instructions && (
					<p className="text-omp-xs leading-relaxed break-words whitespace-pre-wrap text-(--omp-muted)">
						{request.instructions}
					</p>
				)}
				<div className="rounded-md border border-(--omp-border-muted) bg-(--omp-code-bg) px-2.5 py-2 font-mono text-omp-xs break-all text-(--omp-md-link)">
					{target}
				</div>
				{opened && !loginPrompt && (
					<div className="flex items-center gap-2 text-omp-xs text-(--omp-muted)" role="status">
						<Spinner size="sm" />
						<span>{t("extDialog.openUrl.waiting")}</span>
					</div>
				)}
				{prompt &&
					(loginPrompt || pasting ? (
						<form
							className="space-y-1.5"
							onSubmit={event => {
								event.preventDefault();
								const value = code.trim();
								if (!codePrompt || checking || (!value && !codePrompt.allowEmpty)) return;
								onCode(codePrompt, value);
								setAnswered(codePrompt);
								setCode("");
								setRevealed(false);
							}}
						>
							{loginPrompt && (
								<p className="text-omp-md font-medium text-(--omp-text-secondary)">{loginPrompt.title}</p>
							)}
							<div className="flex items-center gap-2">
								<div className="relative min-w-0 flex-1">
									<Input
										// Keyed: the next question in a sign-in takes the focus back.
										key={prompt.id}
										aria-label={fieldLabel}
										autoComplete="off"
										autoFocus
										className={masked ? "pr-8" : undefined}
										disabled={checking}
										onChange={event => setCode(event.target.value)}
										placeholder={loginPrompt ? loginPrompt.placeholder : fieldLabel}
										spellCheck={false}
										type={masked && !revealed ? "password" : "text"}
										value={code}
									/>
									{masked && (
										<button
											aria-label={revealed ? t("common.hideValue") : t("common.revealValue")}
											className="absolute right-2 top-1/2 -translate-y-1/2 text-(--omp-dim) transition-colors hover:text-(--omp-text)"
											onClick={() => setRevealed(prev => !prev)}
											type="button"
										>
											{revealed ? <EyeOff size={13} /> : <Eye size={13} />}
										</button>
									)}
								</div>
								<Button
									disabled={checking || (!code.trim() && !prompt.allowEmpty)}
									size="sm"
									type="submit"
									variant={loginPrompt ? "primary" : "secondary"}
								>
									{checking ? t("extDialog.openUrl.pasteChecking") : submitLabel}
								</Button>
							</div>
							{retry && <p className="text-omp-xs text-(--omp-error)">{t("extDialog.openUrl.pasteRetry")}</p>}
						</form>
					) : (
						<button
							className="text-omp-xs text-(--omp-md-link) hover:underline"
							onClick={() => setPasting(true)}
							type="button"
						>
							{t("extDialog.openUrl.pasteToggle")}
						</button>
					))}
				<div className="flex items-center justify-end gap-2">
					<Button onClick={onCancel} size="sm" variant="ghost">
						{t("common.cancel")}
					</Button>
					<Button
						autoFocus={!loginPrompt}
						disabled={!safeExternal}
						icon={<ExternalLink size={12} />}
						onClick={() => {
							if (!safeExternal) return;
							void window.omp.system
								.openExternal(target)
								.then(() => {
									if (mountedRef.current) setOpened(true);
								})
								.catch(cause => {
									toast({ variant: "error", message: describeError(cause) });
								});
						}}
						size="sm"
						variant={opened || loginPrompt ? "secondary" : "primary"}
					>
						{opened ? t("extDialog.openUrl.openAgain") : t("extDialog.openUrl.open")}
					</Button>
				</div>
				{!opened && !loginPrompt && (
					<p className="text-right text-omp-xs text-(--omp-dim)">{t("extDialog.openUrl.hint")}</p>
				)}
			</div>
		</Modal>
	);
}

function ActiveDialog({
	request,
	remaining,
	codePrompt,
}: {
	request: ExtensionUIRequest;
	remaining: number | null;
	/** The paste prompt that belongs to an `open_url` request. */
	codePrompt?: CodePrompt;
}) {
	const t = useT();
	const answeredIdRef = useRef<string | null>(null);
	const respond = (response: ExtensionResponse) => {
		if (answeredIdRef.current === request.id) return;
		answeredIdRef.current = request.id;
		answerExtensionRequest(request.id, response);
	};
	const cancel = () => respond({ cancelled: true });

	switch (request.method) {
		case "customView":
			return (
				<Modal open onClose={cancel} title={t("cmd.extensions")} size="sm">
					<div className="flex flex-col items-start gap-3">
						{request.rows.map((row, index) =>
							row.kind === "text" ? (
								<p key={index} className="whitespace-pre-wrap break-words text-omp-sm">
									{row.text}
								</p>
							) : (
								<Button
									key={row.id}
									disabled={row.disabled}
									onClick={() =>
										window.omp.ui.respondExtensionUi({
											type: "extension_ui_response",
											id: request.id,
											actionId: row.id,
										})
									}
									size="sm"
									variant="secondary"
								>
									{row.text}
								</Button>
							),
						)}
					</div>
				</Modal>
			);
		case "select":
			return isApprovalRequest(request) ? (
				<ApprovalDialog
					footer={<TimeoutFooter remaining={remaining} />}
					key={request.id}
					onRespond={respond}
					request={request}
				/>
			) : (
				<SelectDialog
					onCancel={cancel}
					onValue={value => respond({ value })}
					remaining={remaining}
					request={request}
				/>
			);
		case "confirm":
			return (
				<ConfirmDialog
					onCancel={cancel}
					onConfirm={confirmed => respond({ confirmed })}
					remaining={remaining}
					request={request}
				/>
			);
		case "input":
			return (
				// Keyed: consecutive input requests must not inherit the previous
				// request's typed draft.
				<InputDialog
					key={request.id}
					onCancel={cancel}
					onValue={value => respond({ value })}
					remaining={remaining}
					request={request}
				/>
			);
		case "askDialog":
			return (
				<AskDialog
					key={request.id}
					onCancel={cancel}
					onSubmit={result => respond({ askDialog: result })}
					remaining={remaining}
					request={request}
				/>
			);
		case "ask":
			// Upstream's opt-in protocol (enabled via set_ask_dialog at session
			// start): same dialog, but the wire wants one `answers` entry per
			// question. "Chat instead" has no answers shape — report it as a cancel.
			return (
				<AskDialog
					key={request.id}
					onCancel={cancel}
					onSubmit={result =>
						respond(
							result.kind === "submit"
								? {
										answers: result.results.map(item => ({
											id: item.id,
											selectedOptions: item.selectedOptions,
											customInput: item.customInput,
										})),
									}
								: { cancelled: true },
						)
					}
					remaining={remaining}
					request={request}
				/>
			);
		case "form":
			return (
				<FormDialog
					cards={request.cards}
					declinable={request.declinable}
					draftKey={request.id}
					footer={<TimeoutFooter remaining={remaining} />}
					key={request.id}
					onCancel={cancel}
					onDecline={request.declinable ? () => respond({ declined: true }) : undefined}
					onSubmit={formData => respond({ formData })}
					sections={request.sections}
				/>
			);
		case "searchSelect":
			return (
				<SearchSelectDialog
					key={request.id}
					onCancel={cancel}
					onValue={value => respond({ value })}
					remaining={remaining}
					request={request}
				/>
			);
		case "editor":
			return (
				<EditorDialog key={request.id} onCancel={cancel} onValue={value => respond({ value })} request={request} />
			);
		case "open_url":
			// Keyed: `opened` and paste state must reset per request.
			return (
				<OpenUrlDialog
					codePrompt={codePrompt}
					key={request.id}
					onCancel={() => {
						// Cancelling the sign-in also answers its paste prompt, so the
						// prompt cannot surface as its own dialog in between.
						if (codePrompt) answerExtensionRequest(codePrompt.id, { cancelled: true });
						cancel();
					}}
					onCode={(prompt, value) => answerExtensionRequest(prompt.id, { value })}
					request={request}
				/>
			);
		default:
			return null;
	}
}

export type InlineAskRequest = Extract<QueuedExtensionUIRequest, { method: "form" | "ask" | "askDialog" }>;
export type QueuedApprovalRequest = ApprovalSelect & { receivedAt?: number };

export function isInlineAskRequest(request: QueuedExtensionUIRequest): request is InlineAskRequest {
	return request.method === "form" || request.method === "ask" || request.method === "askDialog";
}

export function answerAskQuestionsRequest(
	request: Extract<ExtensionUIRequest, { method: "ask" | "askDialog" }>,
	result: ExtensionAskDialogResult,
): void {
	if (request.method === "askDialog") {
		answerExtensionRequest(request.id, { askDialog: result });
		return;
	}
	answerExtensionRequest(
		request.id,
		result.kind === "submit"
			? {
					answers: result.results.map(item => ({
						id: item.id,
						selectedOptions: item.selectedOptions,
						customInput: item.customInput,
					})),
				}
			: { cancelled: true },
	);
}

/** When inline ask is enabled, every ask (`form`/`ask`/`askDialog`) stays in its own tab's conversation (#78). */
export function useInlineAskRequest(): InlineAskRequest | undefined {
	const askInline = useUiStore(state => state.askInline);
	const request = useExtensionUiStore(state => state.pendingRequests.find(isInlineAskRequest));
	return askInline ? request : undefined;
}

/** When inline approval is enabled, every tool/Bash approval stays in its own tab's conversation (#125). */
export function useInlineApprovalRequest(): QueuedApprovalRequest | undefined {
	const approvalInline = useUiStore(state => state.approvalInline);
	const request = useExtensionUiStore(state =>
		state.pendingRequests.find((req): req is QueuedApprovalRequest => isApprovalRequest(req)),
	);
	return approvalInline ? request : undefined;
}

export function ExtensionDialog() {
	// Dialog surface is global: non-inline blocking requests (confirms,
	// sign-in prompts, and modal approvals/asks) from background tabs still
	// surface here so their agent never hangs silently. When `askInline` or
	// `approvalInline` is on, matching requests stay parked in their own tab's
	// inline card instead of popping a modal over Settings or another tab (#78, #125).
	const pending = useAllPendingRequests();
	latestPendingRequests = pending;
	const latestPendingRef = useRef(pending);
	latestPendingRef.current = pending;
	const focusedPending = useExtensionUiStore(state => state.pendingRequests);
	const askInline = useUiStore(state => state.askInline);
	const approvalInline = useUiStore(state => state.approvalInline);

	const request = useMemo(
		() =>
			pending.find(
				req =>
					!NON_DIALOG_METHODS.has(req.method) &&
					!belongsToOpenUrl(req, pending) &&
					!(askInline && isInlineAskRequest(req)) &&
					!(approvalInline && isApprovalRequest(req)),
			) ?? null,
		[pending, askInline, approvalInline],
	);
	const codePrompt = useMemo(
		() =>
			request?.method === "open_url"
				? pending.find((req): req is CodePrompt => req.method === "input" && signInOwner(req) === request.id)
				: undefined,
		[pending, request],
	);
	const remaining = useCountdown(request);

	// Consume non-dialog requests in place. Editor/title mutations must target
	// real GUI surfaces directly; dispatching listenerless events drops them.
	useEffect(() => {
		for (const req of focusedPending) {
			if (req.method === "notify") {
				// Suppress xdev mount notifications — they are startup-time
				// informational messages that don't need user attention.
				if (!req.message.startsWith("xd://: mounted")) {
					toast({
						variant: req.notifyType ?? "info",
						message: req.message,
						durationMs: 6000,
					});
				}
				removeExtensionRequest(req.id);
			} else if (req.method === "set_editor_text") {
				window.dispatchEvent(
					new CustomEvent("omp:fill-composer", {
						detail: {
							text: req.text,
							images: req.images,
							...(req.audios?.length ? { audios: req.audios } : {}),
							prepend: req.prepend,
						},
					}),
				);
				removeExtensionRequest(req.id);
			} else if (req.method === "setTitle") {
				document.title = req.title;
				removeExtensionRequest(req.id);
			} else if (NON_DIALOG_METHODS.has(req.method)) {
				removeExtensionRequest(req.id);
			}
		}
	}, [focusedPending]);

	// Enforce deadlines for ALL pending blocking requests (modal, inline-suppressed,
	// and background-tab alike) in one always-mounted effect so unmounted inline
	// cards still auto-cancel on schedule (UX-B06).
	useEffect(() => {
		const timed: Array<{ req: QueuedExtensionUIRequest; deadline: number }> = [];
		for (const req of pending) {
			if (NON_DIALOG_METHODS.has(req.method)) continue;
			const timeoutMs = requestTimeoutMs(req);
			if (timeoutMs === undefined) continue;
			timed.push({ req, deadline: requestReceivedAt(req) + timeoutMs });
		}
		if (timed.length === 0) return;

		let cancelTimer: (() => void) | null = null;
		const schedule = () => {
			cancelTimer = null;
			const now = Date.now();
			let nextDelay: number | null = null;
			for (const { req, deadline } of timed) {
				if (settledRequests.has(req) || !latestPendingRef.current.includes(req)) continue;
				const delay = deadline - now;
				if (delay <= 0) {
					expireExtensionRequest(req);
				} else if (nextDelay === null || delay < nextDelay) {
					nextDelay = delay;
				}
			}
			if (nextDelay !== null) {
				const id = setTimeout(schedule, Math.min(nextDelay, MAX_TIMEOUT_DELAY_MS));
				cancelTimer = () => clearTimeout(id);
			}
		};
		schedule();
		return () => {
			cancelTimer?.();
		};
	}, [pending]);

	return <>{request && <ActiveDialog codePrompt={codePrompt} remaining={remaining} request={request} />}</>;
}
