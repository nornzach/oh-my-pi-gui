/**
 * The agent's `ask` form as one dialog. The sidecar parses the model's HTML and
 * sends structured sections, so nothing model-written is injected as markup.
 * Text rules (type, pattern, min/max) provide advisory validation.
 */

import { Check, RotateCcw } from "lucide-react";
import { type ReactNode, type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	ExtensionFormBlock,
	ExtensionFormChoiceField,
	ExtensionFormField,
	ExtensionFormSection,
	ExtensionFormSpan,
	ExtensionFormTextField,
	ExtensionSwipeCard,
} from "../../../shared/rpc-types";
import { cx, sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { forgetFormDraft, readFormDraft, writeFormDraft } from "../../stores/extension-ui";
import { Button, Input, Modal, TextArea } from "../common";
import { CopyButton } from "../common/CopyButton";
import { isTopmostDialog } from "../common/dialog-layer";

/** One selectable row; `multi` draws a checkbox, otherwise a radio. */
export function ChoiceRow({
	checked,
	multi,
	disabled,
	copyLabel,
	onClick,
	children,
}: {
	checked: boolean;
	multi: boolean;
	disabled?: boolean;
	copyLabel: string;
	onClick: () => void;
	children: ReactNode;
}) {
	return (
		<div className="flex items-center gap-1">
			<button
				aria-pressed={checked}
				className={cx(
					"flex min-w-0 flex-1 items-start gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-(--omp-border-accent)",
					checked
						? "border-(--omp-border-accent) bg-(--omp-selected-bg)"
						: "border-(--omp-border-muted) hover:border-(--omp-border-accent) hover:bg-(--omp-selected-bg)",
					disabled && "cursor-not-allowed opacity-50",
				)}
				disabled={disabled}
				onClick={event => {
					const selection = window.getSelection?.();
					if (
						event.detail > 0 &&
						selection &&
						!selection.isCollapsed &&
						event.currentTarget.contains(selection.anchorNode)
					)
						return;
					onClick();
				}}
				type="button"
			>
				<span
					className={cx(
						"mt-px flex h-3.5 w-3.5 shrink-0 items-center justify-center border transition-colors",
						multi ? "rounded-[3px]" : "rounded-full",
						checked
							? "border-(--omp-accent) text-(--omp-accent)"
							: "border-(--omp-border-strong) text-transparent",
					)}
				>
					{multi ? <Check size={10} strokeWidth={3} /> : <span className="h-1.5 w-1.5 rounded-full bg-current" />}
				</span>
				<span className="min-w-0 flex-1 select-text">{children}</span>
			</button>
			<CopyButton text={copyLabel} />
		</div>
	);
}

export function CustomAnswerInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
	const t = useT();
	return (
		<TextArea
			autoComplete="off"
			className="max-h-48 [field-sizing:content]"
			onChange={event => onChange(event.target.value)}
			placeholder={t("extDialog.ask.customPlaceholder")}
			rows={1}
			value={value}
		/>
	);
}

interface ChoiceDraft {
	checked: ReadonlySet<number>;
	other: string;
}
export type FormFieldDraft = string | ChoiceDraft;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isSpans(value: unknown): value is ExtensionFormSpan[] {
	return (
		Array.isArray(value) &&
		value.every(
			span =>
				isRecord(span) &&
				typeof span.text === "string" &&
				(span.style === undefined ||
					span.style === "code" ||
					span.style === "strong" ||
					span.style === "em" ||
					span.style === "mark"),
		)
	);
}

function isFormField(value: unknown): value is ExtensionFormField {
	if (!isRecord(value) || typeof value.name !== "string" || typeof value.required !== "boolean") return false;
	if (value.kind === "text") {
		return (
			typeof value.type === "string" &&
			typeof value.multiline === "boolean" &&
			isSpans(value.label) &&
			typeof value.value === "string" &&
			typeof value.placeholder === "string" &&
			typeof value.rows === "number" &&
			(value.min === undefined || typeof value.min === "number") &&
			(value.max === undefined || typeof value.max === "number") &&
			(value.minLength === undefined || typeof value.minLength === "number") &&
			(value.maxLength === undefined || typeof value.maxLength === "number") &&
			(value.pattern === undefined || typeof value.pattern === "string")
		);
	}
	return (
		value.kind === "choice" &&
		typeof value.multi === "boolean" &&
		typeof value.select === "boolean" &&
		typeof value.other === "boolean" &&
		isSpans(value.label) &&
		Array.isArray(value.options) &&
		value.options.every(
			option =>
				isRecord(option) &&
				typeof option.value === "string" &&
				isSpans(option.label) &&
				typeof option.checked === "boolean" &&
				typeof option.disabled === "boolean",
		)
	);
}

function isFormBlock(value: unknown): value is ExtensionFormBlock {
	if (!isRecord(value) || typeof value.kind !== "string") return false;
	switch (value.kind) {
		case "text":
			return isSpans(value.spans) && typeof value.heading === "boolean";
		case "list":
			return (
				typeof value.ordered === "boolean" && Array.isArray(value.items) && value.items.every(item => isSpans(item))
			);
		case "pre":
			return typeof value.text === "string";
		case "mermaid":
			return typeof value.source === "string";
		case "table":
			return (
				typeof value.headerRows === "number" &&
				Array.isArray(value.rows) &&
				value.rows.every(row => Array.isArray(row) && row.every(cell => isSpans(cell)))
			);
		case "field":
			return isFormField(value.field);
		default:
			return false;
	}
}

function validFormSections(value: unknown): value is ExtensionFormSection[] {
	return (
		Array.isArray(value) &&
		value.every(
			section =>
				isRecord(section) &&
				isSpans(section.title) &&
				Array.isArray(section.blocks) &&
				section.blocks.every(isFormBlock),
		)
	);
}

function isSwipeCard(value: unknown): value is ExtensionSwipeCard {
	return (
		isRecord(value) &&
		typeof value.name === "string" &&
		typeof value.yes === "string" &&
		typeof value.no === "string" &&
		Array.isArray(value.blocks) &&
		value.blocks.every(isFormBlock)
	);
}

function validSwipeCards(value: unknown): value is ExtensionSwipeCard[] {
	return Array.isArray(value) && value.every(isSwipeCard);
}

function plainText(spans: ExtensionFormSpan[]): string {
	return sanitizeToolText(spans.map(span => span.text).join(""));
}

function Spans({ spans }: { spans: ExtensionFormSpan[] }) {
	return (
		<>
			{spans.map((span, index) => {
				const text = sanitizeToolText(span.text);
				if (span.style === "code") {
					return (
						<code className="rounded bg-(--omp-code-bg) px-1 font-mono" key={index}>
							{text}
						</code>
					);
				}
				if (span.style === "strong") return <strong key={index}>{text}</strong>;
				if (span.style === "em") return <em key={index}>{text}</em>;
				if (span.style === "mark") {
					return (
						<mark className="rounded-sm bg-(--omp-selected-bg) px-0.5 text-inherit" key={index}>
							{text}
						</mark>
					);
				}
				return <span key={index}>{text}</span>;
			})}
		</>
	);
}

function initialDraft(field: ExtensionFormField): FormFieldDraft {
	if (field.kind === "text") return field.value;
	return {
		checked: new Set(field.options.flatMap((option, index) => (option.checked && !option.disabled ? [index] : []))),
		other: "",
	};
}

function isBlank(field: ExtensionFormField, draft: FormFieldDraft | undefined): boolean {
	if (typeof draft === "string") return draft.trim() === "";
	return field.kind === "choice" && (draft === undefined || (draft.checked.size === 0 && draft.other.trim() === ""));
}

function choiceFormValue(field: ExtensionFormChoiceField, draft: ChoiceDraft): string | string[] | undefined {
	const values = field.options.flatMap((option, index) => (draft.checked.has(index) ? [option.value] : []));
	const other = field.other ? draft.other.trim() : "";
	if (field.multi) return other ? [...values, other] : values;
	return other || values[0];
}

function formDataOf(fields: ExtensionFormField[], drafts: FormFieldDraft[]): Record<string, string | string[]> {
	const data: Record<string, string | string[]> = {};
	fields.forEach((field, index) => {
		const draft = drafts[index];
		const value =
			typeof draft === "string"
				? draft
				: draft && field.kind === "choice"
					? choiceFormValue(field, draft)
					: undefined;
		if (value !== undefined) data[field.name] = value;
	});
	return data;
}

function TextFieldInput({
	field,
	value,
	error,
	onChange,
}: {
	field: ExtensionFormTextField;
	value: string;
	error: string | undefined;
	onChange: (value: string, invalid: boolean) => void;
}) {
	const shared = {
		autoComplete: "off",
		error,
		label: plainText(field.label),
		placeholder: field.placeholder,
		required: field.required,
		value,
	};
	if (field.multiline) {
		return (
			<TextArea
				{...shared}
				onChange={event => onChange(event.target.value, event.target.validity?.valid === false)}
				rows={field.rows}
			/>
		);
	}
	return (
		<Input
			{...shared}
			max={field.max}
			min={field.min}
			onChange={event => onChange(event.target.value, event.target.validity?.valid === false)}
			pattern={field.pattern}
			step={field.type === "number" || field.type === "range" ? "any" : undefined}
			type={field.type === "range" ? "number" : field.type}
		/>
	);
}

function ChoiceFieldInput({
	field,
	draft,
	error,
	onChange,
}: {
	field: ExtensionFormChoiceField;
	draft: ChoiceDraft;
	error: string | undefined;
	onChange: (draft: ChoiceDraft) => void;
}) {
	const toggle = (index: number) => {
		if (!field.multi) {
			onChange({ checked: new Set([index]), other: "" });
			return;
		}
		const checked = new Set(draft.checked);
		if (checked.has(index)) checked.delete(index);
		else checked.add(index);
		onChange({ ...draft, checked });
	};
	return (
		<div className="space-y-1">
			{field.label.length > 0 && (
				<p className="text-omp-xs font-medium break-words whitespace-pre-wrap text-(--omp-text)">
					<Spans spans={field.label} />
				</p>
			)}
			{field.options.map((option, index) => (
				<ChoiceRow
					checked={draft.checked.has(index)}
					copyLabel={plainText(option.label)}
					disabled={option.disabled}
					key={index}
					multi={field.multi}
					onClick={() => toggle(index)}
				>
					<span className="block text-omp-xs break-words whitespace-pre-wrap text-(--omp-text)">
						<Spans spans={option.label} />
					</span>
				</ChoiceRow>
			))}
			{field.other && (
				<CustomAnswerInput
					onChange={other => {
						// Single choice: typing an answer replaces the picked option.
						onChange({ other, checked: !field.multi && other.trim() !== "" ? new Set() : draft.checked });
					}}
					value={draft.other}
				/>
			)}
			{error && <p className="text-omp-xs text-(--omp-error)">{error}</p>}
		</div>
	);
}

function ContextBlock({ block }: { block: Exclude<ExtensionFormBlock, { kind: "field" }> }) {
	switch (block.kind) {
		case "text":
			return (
				<p
					className={cx(
						"text-omp-xs leading-relaxed break-words whitespace-pre-wrap text-(--omp-text)",
						block.heading && "font-medium",
					)}
				>
					<Spans spans={block.spans} />
				</p>
			);
		case "list": {
			const List = block.ordered ? "ol" : "ul";
			return (
				<List
					className={cx(
						"space-y-0.5 pl-5 text-omp-xs text-(--omp-text)",
						block.ordered ? "list-decimal" : "list-disc",
					)}
				>
					{block.items.map((item, index) => (
						<li key={index}>
							<Spans spans={item} />
						</li>
					))}
				</List>
			);
		}
		case "pre":
			return (
				<pre className="overflow-x-auto rounded-md bg-(--omp-code-bg) px-2.5 py-2 font-mono text-omp-xs text-(--omp-text)">
					{sanitizeToolText(block.text)}
				</pre>
			);
		case "mermaid":
			return (
				<pre className="overflow-x-auto rounded-md bg-(--omp-code-bg) px-2.5 py-2 font-mono text-omp-xs text-(--omp-text)">
					{sanitizeToolText(block.source)}
				</pre>
			);
		case "table":
			return (
				<div className="overflow-x-auto">
					<table className="w-full text-left text-omp-xs text-(--omp-text)">
						<tbody>
							{block.rows.map((row, rowIndex) => {
								const Cell = rowIndex < block.headerRows ? "th" : "td";
								return (
									<tr className="border-b border-(--omp-border-muted)" key={rowIndex}>
										{row.map((cell, cellIndex) => (
											<Cell className="px-1.5 py-1 align-top" key={cellIndex}>
												<Spans spans={cell} />
											</Cell>
										))}
									</tr>
								);
							})}
						</tbody>
					</table>
				</div>
			);
	}
}

type SwipeCardDecision = boolean | "skipped";

const EDITABLE_SELECTOR = "input, textarea, select, [contenteditable='true']";
const INTERACTIVE_ACTIVATION_SELECTOR = "button, a, input, textarea, select, [contenteditable='true']";
const INTERACTIVE_OUTSIDE_SELECTOR =
	"button, a, input, textarea, select, [contenteditable='true'], [role='button'], [role='menuitem'], [role='option'], [role='tab'], [role='listbox']";

function SwipeDeck({
	cards,
	cardIndex,
	cardAnswers,
	isModal,
	containerRef,
	onDecide,
	onUndo,
	onJump,
	onSubmit,
}: {
	cards: ExtensionSwipeCard[];
	cardIndex: number;
	cardAnswers: Record<string, SwipeCardDecision>;
	isModal: boolean;
	containerRef: RefObject<HTMLElement | null>;
	onDecide: (choice: SwipeCardDecision) => void;
	onUndo: () => void;
	onJump: (index: number) => void;
	onSubmit: () => void;
}) {
	const t = useT();
	const currentCard = cardIndex < cards.length ? cards[cardIndex] : undefined;
	const currentAnswer = currentCard ? cardAnswers[currentCard.name] : undefined;
	const answeredCount = cards.reduce(
		(count, card) => (typeof cardAnswers[card.name] === "boolean" ? count + 1 : count),
		0,
	);

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || isImeKeyEvent(event) || event.metaKey || event.ctrlKey || event.altKey) return;
			const target = event.target instanceof HTMLElement ? event.target : null;
			if (target?.closest(EDITABLE_SELECTOR)) return;

			if (isModal) {
				const dialog = containerRef.current?.closest<HTMLElement>('[role="dialog"]') ?? null;
				if (dialog && !isTopmostDialog(dialog)) return;
			} else {
				if (document.querySelector('[role="dialog"][aria-modal="true"], .omp-dialog-overlay')) return;
				const container = containerRef.current;
				const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
				const inContainer = Boolean(
					container && ((target && container.contains(target)) || (active && container.contains(active))),
				);
				if (!inContainer) {
					if (target?.closest(INTERACTIVE_OUTSIDE_SELECTOR) || active?.closest(INTERACTIVE_OUTSIDE_SELECTOR))
						return;
				}
			}

			if (event.key === "Backspace") {
				if (cardIndex > 0) {
					event.preventDefault();
					onUndo();
				}
				return;
			}
			const onInteractive = Boolean(target?.closest(INTERACTIVE_ACTIVATION_SELECTOR));
			if (!currentCard) {
				if (event.key === "Enter" && !onInteractive) {
					event.preventDefault();
					onSubmit();
				}
				return;
			}
			if (event.key === "ArrowLeft") {
				event.preventDefault();
				onDecide(false);
			} else if (event.key === "ArrowRight") {
				event.preventDefault();
				onDecide(true);
			} else if (event.key === " " && !onInteractive) {
				event.preventDefault();
				onDecide("skipped");
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [cardIndex, containerRef, currentCard, isModal, onDecide, onSubmit, onUndo]);

	return (
		<div className="omp-swipe-deck">
			<div className="omp-swipe-header">
				<span>
					{currentCard
						? t("form.swipe.progress", { current: cardIndex + 1, total: cards.length })
						: t("form.swipe.complete")}
				</span>
				<div
					aria-label={t("form.swipe.progress", {
						current: Math.min(cardIndex + 1, cards.length),
						total: cards.length,
					})}
					className="omp-swipe-dots"
					role="tablist"
				>
					{cards.map((card, index) => {
						const answer = cardAnswers[card.name];
						const dotState =
							index === cardIndex
								? "active"
								: answer === true
									? "yes"
									: answer === false
										? "no"
										: answer === "skipped"
											? "skipped"
											: undefined;
						return (
							<button
								aria-label={t("form.swipe.progress", { current: index + 1, total: cards.length })}
								aria-selected={index === cardIndex}
								className="omp-swipe-dot cursor-pointer border-0 p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--omp-accent)"
								data-state={dotState}
								key={card.name || index}
								onClick={() => onJump(index)}
								role="tab"
								title={card.name}
								type="button"
							/>
						);
					})}
				</div>
			</div>

			{currentCard ? (
				<>
					<div className="omp-swipe-card">
						{currentCard.blocks.map((block, blockIndex) =>
							block.kind === "field" ? null : <ContextBlock block={block} key={blockIndex} />,
						)}
					</div>
					<div className="omp-swipe-actions">
						<button
							aria-pressed={currentAnswer === false}
							className="omp-swipe-btn"
							data-tone="no"
							onClick={() => onDecide(false)}
							type="button"
						>
							{sanitizeToolText(currentCard.no)}
						</button>
						<button
							aria-pressed={currentAnswer === "skipped"}
							className="omp-swipe-btn"
							data-tone="skip"
							onClick={() => onDecide("skipped")}
							type="button"
						>
							{t("form.swipe.skip")}
						</button>
						<button
							aria-pressed={currentAnswer === true}
							className="omp-swipe-btn"
							data-tone="yes"
							onClick={() => onDecide(true)}
							type="button"
						>
							{sanitizeToolText(currentCard.yes)}
						</button>
					</div>
					<div className="flex items-center justify-between gap-2 text-omp-xs text-(--omp-dim)">
						<span>
							{t("form.swipe.hint", {
								no: sanitizeToolText(currentCard.no),
								yes: sanitizeToolText(currentCard.yes),
							})}
						</span>
						{cardIndex > 0 && (
							<Button icon={<RotateCcw size={12} />} onClick={onUndo} size="sm" type="button" variant="ghost">
								{t("form.swipe.undo")}
							</Button>
						)}
					</div>
				</>
			) : (
				<div className="omp-swipe-card items-center text-center">
					<p className="text-omp-sm font-medium text-(--omp-text)">{t("form.swipe.complete")}</p>
					<p className="text-omp-xs text-(--omp-muted)">
						{t("form.swipe.answered", { answered: answeredCount, total: cards.length })}
					</p>
					{cards.length > 0 && (
						<div className="pt-1">
							<Button icon={<RotateCcw size={12} />} onClick={onUndo} size="sm" type="button" variant="ghost">
								{t("form.swipe.undo")}
							</Button>
						</div>
					)}
				</div>
			)}
		</div>
	);
}

export interface AskFormBodyProps {
	sections: ExtensionFormSection[];
	cards?: ExtensionSwipeCard[];
	declinable?: boolean;
	/** Countdown shown beside the buttons. */
	footer: ReactNode;
	onSubmit: (formData: Record<string, string | string[] | boolean>) => void;
	onCancel: () => void;
	onDecline?: () => void;
	/** Pending request id: drafts survive switching between the modal and the inline card. */
	draftKey?: string;
	/** True when rendered inside a modal dialog; false when rendered inline in the transcript. */
	isModal?: boolean;
	/** Optional enclosing container ref for scoping keyboard shortcuts when rendered inline. */
	containerRef?: RefObject<HTMLElement | null>;
}

export function AskFormBody({
	sections,
	cards,
	declinable,
	footer,
	onSubmit,
	onCancel,
	onDecline,
	draftKey,
	isModal = true,
	containerRef,
}: AskFormBodyProps) {
	const t = useT();
	const formRef = useRef<HTMLFormElement | null>(null);
	const effectiveContainerRef = containerRef ?? formRef;
	const safeCards = cards === undefined ? [] : validSwipeCards(cards) ? cards : null;
	const safeSections = validFormSections(sections)
		? sections
		: sections === undefined && safeCards !== null && safeCards.length > 0
			? []
			: null;
	const isValid = safeSections !== null && safeCards !== null;
	const fields = useMemo(
		() =>
			safeSections?.flatMap(section =>
				section.blocks.flatMap(block => (block.kind === "field" && block.field.name ? [block.field] : [])),
			) ?? [],
		[safeSections],
	);
	const [drafts, setDrafts] = useState<FormFieldDraft[]>(
		() => readFormDraft(draftKey)?.fields ?? fields.map(initialDraft),
	);
	const [warnings, setWarnings] = useState<Record<number, boolean>>({});
	const [cardAnswers, setCardAnswers] = useState<Record<string, SwipeCardDecision>>(
		() => readFormDraft(draftKey)?.cards ?? {},
	);
	const [cardIndex, setCardIndex] = useState<number>(() => {
		const saved = readFormDraft(draftKey)?.cardIndex;
		if (typeof saved !== "number" || !safeCards) return 0;
		return Math.max(0, Math.min(saved, safeCards.length));
	});
	const settledRef = useRef(false);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reset once-guard when draftKey switches
	useEffect(() => {
		settledRef.current = false;
	}, [draftKey]);

	const update = (index: number, draft: FormFieldDraft) => {
		const next = drafts.map((item, position) => (position === index ? draft : item));
		setDrafts(next);
		if (draftKey) writeFormDraft(draftKey, { fields: next });
	};

	const cancel = () => {
		if (settledRef.current) return;
		settledRef.current = true;
		if (draftKey) forgetFormDraft(draftKey);
		onCancel();
	};

	const decline = () => {
		if (settledRef.current) return;
		settledRef.current = true;
		if (draftKey) forgetFormDraft(draftKey);
		onDecline?.();
	};

	const submit = useCallback(() => {
		if (!safeSections || !safeCards || settledRef.current) return;
		settledRef.current = true;
		if (draftKey) forgetFormDraft(draftKey);
		const data: Record<string, string | string[] | boolean> = { ...formDataOf(fields, drafts) };
		for (const card of safeCards) {
			const answer = cardAnswers[card.name];
			if (card.name && typeof answer === "boolean") data[card.name] = answer;
		}
		onSubmit(data);
	}, [cardAnswers, draftKey, drafts, fields, onSubmit, safeCards, safeSections]);

	const decideCard = useCallback(
		(choice: SwipeCardDecision) => {
			if (!safeCards || cardIndex >= safeCards.length) return;
			const card = safeCards[cardIndex];
			if (!card) return;
			const nextAnswers = card.name ? { ...cardAnswers, [card.name]: choice } : cardAnswers;
			const nextIndex = Math.min(cardIndex + 1, safeCards.length);
			setCardAnswers(nextAnswers);
			setCardIndex(nextIndex);
			if (draftKey) writeFormDraft(draftKey, { cards: nextAnswers, cardIndex: nextIndex });
		},
		[cardAnswers, cardIndex, draftKey, safeCards],
	);

	const undoCard = useCallback(() => {
		if (!safeCards || cardIndex <= 0) return;
		const prevIndex = cardIndex - 1;
		const prevCard = safeCards[prevIndex];
		const nextAnswers = { ...cardAnswers };
		if (prevCard?.name) delete nextAnswers[prevCard.name];
		setCardAnswers(nextAnswers);
		setCardIndex(prevIndex);
		if (draftKey) writeFormDraft(draftKey, { cards: nextAnswers, cardIndex: prevIndex });
	}, [cardAnswers, cardIndex, draftKey, safeCards]);

	const jumpCard = useCallback(
		(index: number) => {
			if (!safeCards) return;
			const nextIndex = Math.max(0, Math.min(index, safeCards.length));
			setCardIndex(nextIndex);
			if (draftKey) writeFormDraft(draftKey, { cardIndex: nextIndex });
		},
		[draftKey, safeCards],
	);

	const renderField = (field: ExtensionFormField) => {
		const index = fields.indexOf(field);
		const draft = drafts[index];
		if (index < 0 || draft === undefined) return null;
		const wrongLength =
			field.kind === "text" &&
			typeof draft === "string" &&
			draft !== "" &&
			((field.minLength !== undefined && draft.length < field.minLength) ||
				(field.maxLength !== undefined && draft.length > field.maxLength));
		const error =
			field.required && isBlank(field, draft)
				? t("extDialog.form.required")
				: warnings[index] || wrongLength
					? t("extDialog.form.constraint")
					: undefined;
		if (field.kind === "text") {
			return (
				<TextFieldInput
					error={error}
					field={field}
					onChange={(value, warning) => {
						update(index, value);
						setWarnings(current => ({ ...current, [index]: warning }));
					}}
					value={typeof draft === "string" ? draft : ""}
				/>
			);
		}
		return (
			<ChoiceFieldInput
				draft={typeof draft === "string" ? { checked: new Set(), other: "" } : draft}
				error={error}
				field={field}
				onChange={value => update(index, value)}
			/>
		);
	};

	return (
		<form
			className="space-y-5"
			noValidate
			onSubmit={event => {
				event.preventDefault();
				submit();
			}}
			ref={formRef}
		>
			{isValid ? (
				<>
					{safeSections.map((section, sectionIndex) => (
						<div className="space-y-3" key={sectionIndex}>
							{section.title.length > 0 && (
								<h3 className="text-omp-xs font-semibold break-words whitespace-pre-wrap text-(--omp-text)">
									<Spans spans={section.title} />
								</h3>
							)}
							{section.blocks.map((block, blockIndex) => (
								<div key={blockIndex}>
									{block.kind === "field" ? renderField(block.field) : <ContextBlock block={block} />}
								</div>
							))}
						</div>
					))}
					{safeCards.length > 0 && (
						<SwipeDeck
							cardAnswers={cardAnswers}
							cardIndex={cardIndex}
							cards={safeCards}
							containerRef={effectiveContainerRef}
							isModal={isModal}
							onDecide={decideCard}
							onJump={jumpCard}
							onSubmit={submit}
							onUndo={undoCard}
						/>
					)}
				</>
			) : (
				<p role="alert" className="text-omp-sm text-(--omp-error)">
					{t("extDialog.form.invalid")}
				</p>
			)}
			<div className="flex items-center justify-between gap-2 border-t border-(--omp-border-muted) pt-3">
				<div className="flex items-center gap-2">{footer}</div>
				<div className="flex gap-2">
					<Button onClick={cancel} size="sm" type="button" variant="ghost">
						{t("common.cancel")}
					</Button>
					{declinable && onDecline && (
						<Button onClick={decline} size="sm" type="button" variant="secondary">
							{t("form.decline")}
						</Button>
					)}
					<Button disabled={!isValid} size="sm" type="submit" variant="primary">
						{t("extDialog.submit")}
					</Button>
				</div>
			</div>
		</form>
	);
}

export type FormDialogProps = AskFormBodyProps;

export function FormDialog({
	sections,
	cards,
	declinable,
	footer,
	onSubmit,
	onCancel,
	onDecline,
	draftKey,
}: FormDialogProps) {
	const t = useT();
	const handleClose = () => {
		if (draftKey) forgetFormDraft(draftKey);
		onCancel();
	};
	return (
		<Modal onClose={handleClose} open size="lg" title={t("extDialog.ask.title")}>
			<AskFormBody
				cards={cards}
				declinable={declinable}
				draftKey={draftKey}
				footer={footer}
				isModal
				onCancel={onCancel}
				onDecline={onDecline}
				onSubmit={onSubmit}
				sections={sections}
			/>
		</Modal>
	);
}
