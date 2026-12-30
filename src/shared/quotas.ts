/**
 * How provider quota rows rank, shared by the tray menu and the sidebar strip
 * (#28): a row is as urgent as its fullest window, and when more rows exist
 * than fit, the ones nearest their limit stay in view.
 */

import type { TrayQuota, TrayQuotaWindow } from "./ipc-types";

/** Finite fraction normalized to [0, 1], treating non-finite readings as 0. */
function finiteFraction(value: number): number {
	return Number.isFinite(value) ? value : 0;
}

const MEDIA_LIMIT_LABEL_RE = /\bmedia\b/i;

function isMediaOnlyWindow(window: TrayQuotaWindow): boolean {
	return window.limits.length > 0 && window.limits.every(limit => MEDIA_LIMIT_LABEL_RE.test(limit.label));
}

/**
 * The window a row's ring shows: a used-up one first, else the fullest.
 * Media-only budgets (such as Stencil's 30-day `omp pass media` window) never
 * gate chat, so they are excluded whenever at least one non-media window exists.
 */
export function fullestWindow(quota: TrayQuota): TrayQuotaWindow | undefined {
	const primary = quota.windows.filter(window => !isMediaOnlyWindow(window));
	const candidates = primary.length > 0 ? primary : quota.windows;
	let fullest: TrayQuotaWindow | undefined;
	for (const window of candidates) {
		const windowFraction = Number.isFinite(window.fraction) ? window.fraction : -1;
		const fullestFraction = fullest ? (Number.isFinite(fullest.fraction) ? fullest.fraction : -1) : -1;
		if (
			!fullest ||
			Number(window.exhausted) > Number(fullest.exhausted) ||
			(window.exhausted === fullest.exhausted && windowFraction > fullestFraction)
		)
			fullest = window;
	}
	return fullest;
}

/** A quota share as a percent: whole, except near full or empty. */
export function quotaPercentText(fraction: number): string {
	const pct = Math.max(0, finiteFraction(fraction)) * 100;
	return (pct > 99 && pct < 100) || (pct > 0 && pct < 1) ? `${pct.toFixed(1)}%` : `${Math.round(pct)}%`;
}

/** Reports and ranking use consumed share; quota displays use the available share. */
export function remainingQuotaFraction(used: number, exhausted = false): number {
	if (exhausted || !Number.isFinite(used)) return 0;
	return Math.min(1, Math.max(0, 1 - used));
}

/** A ring's color band, on the Usage window's bar thresholds. */
export function quotaLevel(window: Pick<TrayQuotaWindow, "fraction" | "exhausted">): "ok" | "warning" | "critical" {
	const fraction = finiteFraction(window.fraction);
	if (window.exhausted || fraction >= 0.9) return "critical";
	if (fraction >= 0.75) return "warning";
	return "ok";
}

/** How close a row is to its limit: a used-up window above any share. */
function quotaUrgency(quota: TrayQuota): number {
	const window = fullestWindow(quota);
	if (!window) return -1;
	return window.exhausted ? 2 : Number.isFinite(window.fraction) ? window.fraction : -1;
}

/**
 * The rows to show and the rest: with more than `shown` rows, the ones nearest
 * their limit are shown. Both parts keep provider order, so a row does not jump
 * around between readings.
 */
export function splitQuotaRows(quotas: readonly TrayQuota[], shown: number): { top: TrayQuota[]; more: TrayQuota[] } {
	if (shown <= 0) return { top: [], more: [...quotas] };
	if (quotas.length <= shown) return { top: [...quotas], more: [] };
	const nearest = new Set(
		quotas
			.map((quota, index) => ({ index, urgency: quotaUrgency(quota) }))
			.sort((a, b) => b.urgency - a.urgency || a.index - b.index)
			.slice(0, shown)
			.map(entry => entry.index),
	);
	return {
		top: quotas.filter((_, index) => nearest.has(index)),
		more: quotas.filter((_, index) => !nearest.has(index)),
	};
}
