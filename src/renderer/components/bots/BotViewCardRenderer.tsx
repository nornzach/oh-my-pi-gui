import { AlertTriangle, Check, CheckCircle2, Info } from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { BotViewCard } from "../../../shared/bot-protocol";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { Button } from "../common";
import { BotConnectorCard, parseConnectorItems } from "./BotConnectorCard";

export interface BotViewCardRendererProps {
	card: BotViewCard;
	botId?: string;
	hideConnectorOAuthBar?: boolean;
	onAction?: (value: string, options?: { dismissed?: boolean }) => void | boolean | Promise<void | boolean>;
}

interface MetricEntry {
	label: string;
	value: string;
	tone?: "default" | "success" | "warn" | "danger";
	hint?: string;
}

interface OptionEntry {
	label: string;
	value: string;
	description?: string;
}

function asString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : typeof value === "number" ? String(value) : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return fallback;
}

function parseMetrics(data: Record<string, unknown>): MetricEntry[] {
	if (!Array.isArray(data.items)) return [];
	return data.items
		.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
		.map(item => {
			const rawTone = asString(item.tone);
			const tone: MetricEntry["tone"] =
				rawTone === "success" || rawTone === "warn" || rawTone === "danger" ? rawTone : "default";
			return {
				label: asString(item.label),
				value: asString(item.value),
				tone,
				hint: typeof item.hint === "string" ? item.hint : undefined,
			};
		});
}

function parseTable(data: Record<string, unknown>): { columns: string[]; rows: string[][] } {
	const columns = Array.isArray(data.columns) ? data.columns.map(c => asString(c)) : [];
	const rows = Array.isArray(data.rows)
		? data.rows.map(row => (Array.isArray(row) ? row.map(cell => asString(cell)) : []))
		: [];
	return { columns, rows };
}

function parseOptions(data: Record<string, unknown>): OptionEntry[] {
	if (!Array.isArray(data.options)) return [];
	return data.options
		.map(opt => {
			if (typeof opt === "string") return { label: opt, value: opt };
			if (opt && typeof opt === "object") {
				const record = opt as Record<string, unknown>;
				const label = asString(record.label, asString(record.value));
				const value = asString(record.value, label);
				return {
					label,
					value,
					description: typeof record.description === "string" ? record.description : undefined,
				};
			}
			return { label: String(opt), value: String(opt) };
		})
		.filter(opt => opt.label.trim().length > 0 || opt.value.trim().length > 0);
}

const EMPTY_RECORD: Record<string, unknown> = {};

export const BotViewCardRenderer = memo(function BotViewCardRenderer({
	card,
	botId,
	hideConnectorOAuthBar = false,
	onAction,
}: BotViewCardRendererProps) {
	const t = useT();
	const [chosenAnswer, setChosenAnswer] = useState<string | null>(card.answer ?? null);
	const [chosenDismissed, setChosenDismissed] = useState(card.state === "dismissed");
	const inFlightCardIdRef = useRef<string | null>(null);
	const activeCardIdRef = useRef(card.id);
	const mountedRef = useRef(true);
	activeCardIdRef.current = card.id;

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		if (inFlightCardIdRef.current && inFlightCardIdRef.current !== card.id) {
			inFlightCardIdRef.current = null;
		}
		setChosenAnswer(card.answer ?? null);
		setChosenDismissed(card.state === "dismissed");
	}, [card.id, card.state, card.answer]);
	const settledAnswer = chosenAnswer ?? (card.state === "answered" ? (card.answer ?? "") : null);
	const isDismissed = card.state === "dismissed" || chosenDismissed;
	const isSettled = settledAnswer !== null || isDismissed;
	const data = card.data ?? EMPTY_RECORD;

	const handleChoice = (value: string, label: string, dismissed = false) => {
		const cardId = card.id;
		if (isSettled || inFlightCardIdRef.current === cardId) return;
		inFlightCardIdRef.current = cardId;
		setChosenAnswer(label);
		setChosenDismissed(dismissed);
		const resetIfCurrent = () => {
			if (inFlightCardIdRef.current === cardId) inFlightCardIdRef.current = null;
			if (!mountedRef.current || activeCardIdRef.current !== cardId) return;
			setChosenAnswer(null);
			setChosenDismissed(false);
		};
		try {
			const result = dismissed ? onAction?.(value, { dismissed: true }) : onAction?.(value);
			if (result === false) {
				resetIfCurrent();
				return;
			}
			if (result && typeof (result as Promise<void | boolean>).then === "function") {
				void (result as Promise<void | boolean>).then(
					resolved => {
						if (inFlightCardIdRef.current === cardId) inFlightCardIdRef.current = null;
						if (resolved === false) resetIfCurrent();
					},
					() => {
						resetIfCurrent();
					},
				);
			} else if (inFlightCardIdRef.current === cardId) {
				inFlightCardIdRef.current = null;
			}
		} catch {
			resetIfCurrent();
		}
	};

	const connectorItems = useMemo(
		() => (card.kind === "connectors" ? parseConnectorItems(data) : null),
		[card.kind, data],
	);

	if (card.kind === "connectors") {
		const unavailableReason = typeof data.unavailableReason === "string" ? data.unavailableReason : undefined;
		return (
			<BotConnectorCard
				title={card.title}
				botId={botId}
				items={connectorItems ?? []}
				unavailableReason={unavailableReason}
				hideOAuthBar={hideConnectorOAuthBar}
			/>
		);
	}

	if (card.kind === "metrics") {
		const items = parseMetrics(data);
		return (
			<div className="omp-bot-card @container mt-2 p-3">
				{card.title && <div className="mb-2 text-omp-xs font-semibold text-(--omp-text)">{card.title}</div>}
				<div className="grid grid-cols-2 gap-2 @[440px]:grid-cols-3">
					{items.map((item, idx) => (
						<div key={`${item.label}-${idx}`} className="omp-bot-surface-subtle min-w-0 px-2.5 py-2">
							<div className="break-words text-omp-xxs text-(--omp-muted)">{item.label}</div>
							<div
								className={cx(
									"mt-0.5 break-words text-omp-md font-semibold tabular-nums",
									item.tone === "success" && "text-(--omp-success)",
									item.tone === "warn" && "text-(--omp-warning)",
									item.tone === "danger" && "text-(--omp-error)",
									(!item.tone || item.tone === "default") && "text-(--omp-text)",
								)}
							>
								{item.value}
							</div>
							{item.hint && <div className="mt-0.5 break-words text-omp-xxs text-(--omp-dim)">{item.hint}</div>}
						</div>
					))}
				</div>
			</div>
		);
	}

	if (card.kind === "table") {
		const { columns, rows } = parseTable(data);
		return (
			<div className="omp-bot-card mt-2 overflow-hidden">
				{card.title && (
					<div className="border-b border-(--omp-border-muted) px-3 py-2 text-omp-xs font-semibold text-(--omp-text)">
						{card.title}
					</div>
				)}
				<div className="overflow-x-auto">
					<table className="w-full border-collapse text-left text-omp-xs tabular-nums">
						<thead>
							<tr className="border-b border-(--omp-border-muted) bg-(--omp-selected-bg)/50 text-(--omp-muted)">
								{columns.map((column, colIndex) => (
									<th key={`${column}-${colIndex}`} className="px-3 py-1.5 font-medium">
										{column}
									</th>
								))}
							</tr>
						</thead>
						<tbody className="divide-y divide-(--omp-border-muted)">
							{rows.map((row, rowIndex) => (
								<tr
									key={`${row.join("|")}-${rowIndex}`}
									className="transition-colors hover:bg-(--omp-selected-bg)/50"
								>
									{row.map((cell, cellIndex) => (
										<td key={`${rowIndex}-${cellIndex}`} className="px-3 py-1.5 text-(--omp-text)">
											{cell}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</div>
		);
	}

	if (card.kind === "progress") {
		const pct = Math.max(0, Math.min(100, Math.round(asNumber(data.percent))));
		const detail = asString(data.detail);
		return (
			<div className="omp-bot-card mt-2 p-3">
				<div className="flex items-center justify-between gap-2 text-omp-xs">
					<span className="font-medium text-(--omp-text)">{card.title}</span>
					<span className="tabular-nums font-medium text-(--omp-accent)">{pct}%</span>
				</div>
				<div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-(--omp-progress-bg)">
					<div className="h-full rounded-full bg-(--omp-accent)" style={{ width: `${pct}%` }} />
				</div>
				{detail && <div className="mt-1.5 text-omp-xxs text-(--omp-muted)">{detail}</div>}
			</div>
		);
	}

	if (card.kind === "callout") {
		const tone = asString(data.tone, "info");
		const body = asString(data.body);
		const isDanger = tone === "danger";
		const isWarn = tone === "warn";
		const isSuccess = tone === "success";
		return (
			<div
				className={cx(
					"mt-2 flex items-start gap-2.5 rounded-xl border p-3 text-omp-xs",
					isDanger && "border-(--omp-error)/35 bg-(--omp-error-dim)",
					isWarn && "border-(--omp-warning)/35 bg-(--omp-warning-dim)",
					isSuccess && "border-(--omp-success)/35 bg-(--omp-success-dim)",
					!isDanger && !isWarn && !isSuccess && "omp-bot-card",
				)}
			>
				{isSuccess ? (
					<CheckCircle2 size={15} className="mt-0.5 shrink-0 text-(--omp-success)" />
				) : isDanger || isWarn ? (
					<AlertTriangle
						size={15}
						className={cx("mt-0.5 shrink-0", isDanger ? "text-(--omp-error)" : "text-(--omp-warning)")}
					/>
				) : (
					<Info size={15} className="mt-0.5 shrink-0 text-(--omp-accent)" />
				)}
				<div className="min-w-0 flex-1">
					{card.title && <div className="font-semibold text-(--omp-text)">{card.title}</div>}
					{body && <div className="mt-0.5 whitespace-pre-wrap text-(--omp-text-secondary)">{body}</div>}
				</div>
			</div>
		);
	}

	if (card.kind === "options") {
		const description = asString(data.description);
		const options = parseOptions(data);
		const matchedOption =
			settledAnswer !== null
				? options.find(opt => settledAnswer === opt.label || settledAnswer === opt.value)
				: undefined;
		const displayAnswer = matchedOption?.label ?? settledAnswer;
		return (
			<div className="omp-bot-card mt-2 p-3">
				{card.title && <div className="text-omp-xs font-semibold text-(--omp-text)">{card.title}</div>}
				{description && <div className="mt-0.5 text-omp-xxs text-(--omp-muted)">{description}</div>}
				<div className="mt-2.5 flex flex-wrap gap-1.5">
					{options.map((opt, optIndex) => {
						const isSelected = settledAnswer === opt.label || settledAnswer === opt.value;
						return (
							<Button
								key={`${opt.value}-${optIndex}`}
								type="button"
								variant={isSelected ? "primary" : "secondary"}
								size="sm"
								disabled={isSettled}
								title={opt.description}
								onClick={() => handleChoice(opt.value, opt.label)}
							>
								{isSelected && <Check size={12} className="mr-1" />}
								{opt.label}
							</Button>
						);
					})}
				</div>
				{displayAnswer && (
					<div className="mt-2 inline-flex items-center gap-1 text-omp-xxs font-medium text-(--omp-success)">
						<CheckCircle2 size={12} />
						{t("bots.viewCard.answered", { value: displayAnswer })}
					</div>
				)}
			</div>
		);
	}

	if (card.kind === "confirm") {
		const description = asString(data.description);
		const confirmLabel = asString(data.confirmLabel).trim() || t("bots.viewCard.confirm");
		const confirmValue = asString(data.confirmValue).trim() || confirmLabel;
		const cancelLabel = asString(data.cancelLabel).trim() || t("common.cancel");
		const cancelValue = asString(data.cancelValue).trim() || cancelLabel;
		const confirmSelected =
			!isDismissed && settledAnswer !== null && (settledAnswer === confirmLabel || settledAnswer === confirmValue);
		const cancelSelected =
			settledAnswer !== null &&
			(settledAnswer === cancelLabel || settledAnswer === cancelValue || (isDismissed && !confirmSelected));
		const displayConfirmAnswer = confirmSelected ? confirmLabel : cancelSelected ? cancelLabel : settledAnswer;

		return (
			<div className="omp-bot-card mt-2 p-3">
				{card.title && <div className="text-omp-xs font-semibold text-(--omp-text)">{card.title}</div>}
				{description && <div className="mt-0.5 text-omp-xs text-(--omp-text-secondary)">{description}</div>}
				<div className="mt-2.5 flex flex-wrap items-center gap-2">
					<Button
						type="button"
						variant="primary"
						size="sm"
						disabled={isSettled}
						onClick={() => handleChoice(confirmValue, confirmLabel)}
					>
						{confirmSelected && <Check size={12} className="mr-1" />}
						{confirmLabel}
					</Button>
					<Button
						type="button"
						variant="secondary"
						size="sm"
						disabled={isSettled}
						onClick={() => handleChoice(cancelValue, cancelLabel, true)}
					>
						{cancelSelected && <Check size={12} className="mr-1" />}
						{cancelLabel}
					</Button>
				</div>
				{displayConfirmAnswer && (
					<div
						className={cx(
							"mt-2 inline-flex items-center gap-1 text-omp-xxs font-medium",
							isDismissed ? "text-(--omp-muted)" : "text-(--omp-success)",
						)}
					>
						<CheckCircle2 size={12} />
						{t("bots.viewCard.answered", { value: displayConfirmAnswer })}
					</div>
				)}
			</div>
		);
	}

	const fallbackDescription = asString(data.description) || asString(data.body);
	return (
		<div className="omp-bot-card mt-2 p-3" data-view-card-unsupported={String(card.kind)}>
			<div className="flex items-center justify-between gap-2">
				{card.title && <div className="text-omp-xs font-semibold text-(--omp-text)">{card.title}</div>}
				<span className="rounded bg-(--omp-selected-bg) px-1.5 py-0.5 text-omp-xxs text-(--omp-muted)">
					{t("bots.viewCard.unsupportedKind", { kind: String(card.kind) })}
				</span>
			</div>
			{fallbackDescription && (
				<div className="mt-1 whitespace-pre-wrap text-omp-xs text-(--omp-text-secondary)">
					{fallbackDescription}
				</div>
			)}
		</div>
	);
});
