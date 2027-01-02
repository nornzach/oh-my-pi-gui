import {
	forwardRef,
	type InputHTMLAttributes,
	type ReactNode,
	type TextareaHTMLAttributes,
	useCallback,
	useLayoutEffect,
	useRef,
} from "react";
import { isImeKeyEvent } from "../../lib/ime";

const BASE_INPUT =
	"w-full rounded-lg border bg-(--omp-input-bg) leading-[1.45] text-(--omp-text) placeholder:text-(--omp-dim) shadow-(--omp-shadow-sm) transition-[border-color,box-shadow] duration-150 focus:outline-none disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Field metrics. `compact` is the dense-form size (settings rows), the same
 * height and type step as the dropdowns beside it; the default suits dialogs.
 */
const FIELD_SIZE = {
	default: "px-3 py-[9px] text-omp-lg",
	compact: "px-2.5 py-1.5 text-omp-md",
	xs: "px-2 py-1 text-omp-xs",
} as const;

/** Resting hairline + teal focus ring; error swaps both for the error tokens. */
function stateClasses(error: boolean): string {
	return error
		? "border-(--omp-error) focus:border-(--omp-error) focus:shadow-[0_0_0_3px_var(--omp-error-dim)]"
		: "border-(--omp-input-border) hover:border-(--omp-border-strong) focus:border-(--omp-input-focus-border) focus:shadow-[0_0_0_3px_var(--omp-input-glow)] disabled:hover:border-(--omp-input-border)";
}

function FieldShell({
	label,
	error,
	hint,
	className,
	children,
}: {
	label?: string;
	error?: string;
	hint?: string;
	className?: string;
	children: ReactNode;
}) {
	const shellClass = `block ${className ?? ""}`.trim();
	const feedback = error ? (
		<span data-field-error="" className="mt-1.5 block text-omp-md text-(--omp-error)">
			{error}
		</span>
	) : hint ? (
		<span className="mt-1.5 block text-omp-md text-(--omp-dim)">{hint}</span>
	) : null;
	if (!label) {
		return (
			<div className={shellClass}>
				{children}
				{feedback}
			</div>
		);
	}
	return (
		<label className={shellClass}>
			<span className="mb-1.5 block text-omp-md font-medium text-(--omp-text-secondary)">{label}</span>
			{children}
			{feedback}
		</label>
	);
}

export interface InputProps extends InputHTMLAttributes<HTMLInputElement> {
	label?: string;
	error?: string;
	hint?: string;
	/** Monospace (code) styling. */
	mono?: boolean;
	/** Dense-form size; see FIELD_SIZE. */
	compact?: boolean;
	/** Explicit density step (overrides `compact`). */
	fieldSize?: keyof typeof FIELD_SIZE;
	/** Class applied to the outer `<label>` wrapper (for flex/width layout). */
	wrapperClassName?: string;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
	{ label, error, hint, mono, compact, fieldSize, wrapperClassName, className, onKeyDown, ...rest },
	ref,
) {
	const resolvedSize = fieldSize ?? (compact ? "compact" : "default");
	return (
		<FieldShell label={label} error={error} hint={hint} className={wrapperClassName}>
			<input
				ref={ref}
				className={`${BASE_INPUT} ${FIELD_SIZE[resolvedSize]} ${stateClasses(Boolean(error))} ${mono ? "font-mono" : ""} ${className ?? ""}`.trim()}
				onKeyDown={event => {
					if (event.key === "Enter" && isImeKeyEvent(event)) {
						event.preventDefault();
						return;
					}
					onKeyDown?.(event);
				}}
				{...rest}
			/>
		</FieldShell>
	);
});

export interface TextAreaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
	label?: string;
	error?: string;
	hint?: string;
	mono?: boolean;
	/** Dense-form size; see FIELD_SIZE. */
	compact?: boolean;
	/** Grow height with content instead of scrolling. */
	autoGrow?: boolean;
}

export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(function TextArea(
	{ label, error, hint, mono, compact, autoGrow, className, rows = 3, onInput, ...rest },
	ref,
) {
	const innerRef = useRef<HTMLTextAreaElement | null>(null);

	const resize = useCallback(() => {
		const el = innerRef.current;
		if (!el || !autoGrow) return;
		el.style.height = "0px";
		// Border-box height counts the borders scrollHeight leaves out; without
		// them the content overflows by 2px and draws a scrollbar.
		el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
	}, [autoGrow]);

	const value = rest.value;
	useLayoutEffect(() => {
		void value;
		resize();
	}, [resize, value]);

	return (
		<FieldShell label={label} error={error} hint={hint}>
			<textarea
				ref={node => {
					innerRef.current = node;
					if (typeof ref === "function") ref(node);
					else if (ref) ref.current = node;
				}}
				className={`${BASE_INPUT} ${FIELD_SIZE[compact ? "compact" : "default"]} resize-none leading-relaxed ${stateClasses(Boolean(error))} ${mono ? "font-mono" : ""} ${className ?? ""}`.trim()}
				onInput={event => {
					resize();
					onInput?.(event);
				}}
				rows={rows}
				{...rest}
			/>
		</FieldShell>
	);
});
