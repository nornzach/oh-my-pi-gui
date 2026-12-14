/**
 * Dedicated editor for providers.maxInFlightRequests (TUI
 * ProviderLimitsSubmenu parity): one row per provider id with a positive
 * integer concurrency cap, plus a provider dropdown (fed by get_providers
 * through ModelValueSelect) to add rows. Clearing a row's field or clicking
 * remove makes that provider unlimited; picking a provider from the dropdown
 * adds it capped at 1. Commits the whole record on every change (the parent
 * writes via setSetting).
 */

import { X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../../lib/i18n";
import { isImeKeyEvent } from "../../../lib/ime";
import { useModelStore } from "../../../stores/model";
import { toast } from "../../../stores/toast";
import { ModelValueSelect } from "../ModelValueSelect";

const INPUT_CLASS =
	"rounded-md border border-(--omp-input-border) bg-(--omp-input-bg) px-2 py-1 font-mono text-omp-sm text-(--omp-text) outline-none transition-colors focus:border-(--omp-input-focus-border)";

export interface ProviderLimitsEditorProps {
	value: Record<string, unknown>;
	onCommit: (value: Record<string, unknown>) => void;
	disabled?: boolean;
}

function LimitInput({
	limit,
	planMaxInFlight,
	disabled,
	onCommit,
}: {
	limit?: number;
	planMaxInFlight?: number;
	disabled?: boolean;
	/** null removes the row (provider falls back to plan limit or unlimited). */
	onCommit: (limit: number | null) => void;
}) {
	const t = useT();
	const [draft, setDraft] = useState<string | null>(null);
	const cancelledRef = useRef(false);

	const commit = () => {
		if (cancelledRef.current) {
			cancelledRef.current = false;
			setDraft(null);
			return;
		}
		if (draft === null) return;
		const trimmed = draft.trim();
		setDraft(null);
		if (trimmed === "") {
			if (limit !== undefined) onCommit(null);
			return;
		}
		const num = Number(trimmed);
		if (!Number.isFinite(num) || num <= 0) {
			toast({ variant: "warning", message: t("settings.editors.errPositive") });
			return;
		}
		let next = Math.max(1, Math.floor(num));
		if (planMaxInFlight !== undefined && next > planMaxInFlight) {
			next = planMaxInFlight;
			toast({
				variant: "info",
				message: t("settings.editors.limitClampedToPlan", { limit: planMaxInFlight }),
			});
		}
		if (next !== limit) onCommit(next);
	};

	const placeholder =
		planMaxInFlight !== undefined
			? t("settings.editors.limitPlanShort", { limit: planMaxInFlight })
			: t("settings.editors.limitUnlimited");

	return (
		<input
			className={`${INPUT_CLASS} w-24 text-right`}
			disabled={disabled}
			inputMode="numeric"
			onBlur={commit}
			onChange={event => setDraft(event.target.value)}
			onKeyDown={event => {
				if (isImeKeyEvent(event)) return;
				if (event.key === "Enter") event.currentTarget.blur();
				if (event.key === "Escape") {
					event.stopPropagation();
					cancelledRef.current = true;
					setDraft(null);
					event.currentTarget.blur();
				}
			}}
			placeholder={placeholder}
			spellCheck={false}
			value={draft ?? (limit !== undefined ? String(limit) : "")}
		/>
	);
}

export function ProviderLimitsEditor({ value, onCommit, disabled }: ProviderLimitsEditorProps) {
	const t = useT();
	const providers = useModelStore(s => s.providers);
	const refreshProviders = useModelStore(s => s.refreshProviders);

	useEffect(() => {
		if (providers.length === 0) void refreshProviders().catch(() => {});
	}, [providers.length, refreshProviders]);

	const planLimits = useMemo(() => {
		const map = new Map<string, number>();
		for (const p of providers) {
			if (typeof p.planMaxInFlight === "number" && p.planMaxInFlight > 0) {
				map.set(p.id, p.planMaxInFlight);
			}
		}
		return map;
	}, [providers]);

	// Only finite positive numbers render as configured rows; providers with a
	// plan-declared cap also render so users see their enforced ceiling even before overriding.
	const configuredMap = new Map<string, number>();
	for (const [provider, raw] of Object.entries(value)) {
		if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
			configuredMap.set(provider, raw);
		}
	}
	const allProviders = [...new Set([...configuredMap.keys(), ...planLimits.keys()])].sort((a, b) =>
		a.localeCompare(b),
	);

	const setLimit = (provider: string, limit: number | null) => {
		const next: Record<string, unknown> = Object.fromEntries(configuredMap);
		if (limit === null) {
			delete next[provider];
		} else {
			next[provider] = limit;
		}
		onCommit(next);
	};

	return (
		<div className="flex w-full flex-col gap-1">
			{allProviders.map(provider => {
				const limit = configuredMap.get(provider);
				const planCap = planLimits.get(provider);
				return (
					<div className="flex items-center gap-1.5" key={provider}>
						<span className="min-w-0 flex-1 truncate font-mono text-omp-sm text-(--omp-text)" title={provider}>
							{provider}
						</span>
						{planCap !== undefined && (
							<span className="shrink-0 text-omp-xxs text-(--omp-dim)">
								{t("settings.editors.limitPlanBadge", { limit: planCap })}
							</span>
						)}
						<LimitInput
							disabled={disabled}
							limit={limit}
							planMaxInFlight={planCap}
							onCommit={next => setLimit(provider, next)}
						/>
						{!disabled && limit !== undefined && (
							<button
								aria-label={t("settings.editors.kvRemove")}
								className="shrink-0 text-(--omp-dim) hover:text-(--omp-error)"
								onClick={() => setLimit(provider, null)}
								type="button"
							>
								<X size={13} />
							</button>
						)}
					</div>
				);
			})}
			{!disabled && (
				<ModelValueSelect
					disabled={disabled}
					kind="provider"
					onCommit={provider => {
						if (provider !== "" && !configuredMap.has(provider)) {
							setLimit(provider, Math.min(1, planLimits.get(provider) ?? 1));
						}
					}}
					placeholder={t("settings.editors.limitAdd")}
					value=""
				/>
			)}
		</div>
	);
}
