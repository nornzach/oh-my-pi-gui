/**
 * The agent's `ask` form as one dialog. The sidecar parses the model's HTML and
 * sends structured sections, so nothing model-written is injected as markup.
 * Text rules (type, pattern, min/max) provide advisory validation.
 */

import { Check } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import type {
	ExtensionFormBlock,
	ExtensionFormChoiceField,
	ExtensionFormField,
	ExtensionFormSection,
	ExtensionFormSpan,
	ExtensionFormTextField,
} from "../../../shared/rpc-types";
import { cx, sanitizeToolText } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { forgetFormDraft, readFormDraft, writeFormDraft } from "../../stores/extension-ui";
import { Button, Input, Modal, TextArea } from "../common";
import { CopyButton } from "../common/CopyButton";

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

export function AskFormBody({
	sections,
	footer,
	onSubmit,
	onCancel,
	draftKey,
}: {
	sections: ExtensionFormSection[];
	/** Countdown shown beside the buttons. */
	footer: ReactNode;
	onSubmit: (formData: Record<string, string | string[]>) => void;
	onCancel: () => void;
	/** Pending request id: drafts survive switching between the modal and the inline card. */
	draftKey?: string;
}) {
	const t = useT();
	const safeSections = validFormSections(sections) ? sections : null;
	const fields = useMemo(
		() =>
			safeSections?.flatMap(section =>
				section.blocks.flatMap(block => (block.kind === "field" && block.field.name ? [block.field] : [])),
			) ?? [],
		[safeSections],
	);
	const [drafts, setDrafts] = useState<FormFieldDraft[]>(() => readFormDraft(draftKey) ?? fields.map(initialDraft));
	const [warnings, setWarnings] = useState<Record<number, boolean>>({});

	const update = (index: number, draft: FormFieldDraft) => {
		const next = drafts.map((item, position) => (position === index ? draft : item));
		setDrafts(next);
		if (draftKey) writeFormDraft(draftKey, next);
	};

	const cancel = () => {
		if (draftKey) forgetFormDraft(draftKey);
		onCancel();
	};

	const submit = () => {
		if (!safeSections) return;
		if (draftKey) forgetFormDraft(draftKey);
		onSubmit(formDataOf(fields, drafts));
	};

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
		>
			{safeSections ? (
				safeSections.map((section, sectionIndex) => (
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
				))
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
					<Button disabled={!safeSections} size="sm" type="submit" variant="primary">
						{t("extDialog.submit")}
					</Button>
				</div>
			</div>
		</form>
	);
}

export function FormDialog({
	sections,
	footer,
	onSubmit,
	onCancel,
	draftKey,
}: {
	sections: ExtensionFormSection[];
	/** Countdown shown beside the buttons. */
	footer: ReactNode;
	onSubmit: (formData: Record<string, string | string[]>) => void;
	onCancel: () => void;
	draftKey?: string;
}) {
	const t = useT();
	return (
		<Modal onClose={onCancel} open size="lg" title={t("extDialog.ask.title")}>
			<AskFormBody draftKey={draftKey} footer={footer} onCancel={onCancel} onSubmit={onSubmit} sections={sections} />
		</Modal>
	);
}
