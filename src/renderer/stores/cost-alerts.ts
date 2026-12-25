/**
 * Active cost and provider quota alert thresholds.
 * Evaluates live session spend, rolling daily spend, and provider remaining
 * quota percentages, deduplicating alerts per threshold breach so the user
 * gets timely warnings in toasts and the unified Notification Center without
 * alert fatigue.
 */
import { create } from "zustand";
import type { UsageReport } from "../../shared/rpc-types";
import { formatCost } from "../lib/format";
import { translate } from "../lib/i18n";
import { limitRemainingFraction } from "../lib/quota-rows";
import { useNotificationsStore } from "./notifications";
import { toast } from "./toast";

const CONFIG_STORAGE_KEY = "omp.costAlerts.v1";
const DAILY_STORAGE_KEY = "omp.dailySpend.v1";

export interface CostAlertsConfig {
	enabled: boolean;
	sessionUsdLimit: number | null;
	dailyUsdLimit: number | null;
	lowQuotaPercent: number | null;
}

interface DailySpendRecord {
	day: string;
	totalUsd: number;
}

const DEFAULT_CONFIG: CostAlertsConfig = {
	enabled: true,
	sessionUsdLimit: null,
	dailyUsdLimit: null,
	lowQuotaPercent: 15,
};

function todayKey(now = Date.now()): string {
	const d = new Date(now);
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function safeStorage(): Storage | null {
	try {
		return typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage
			? globalThis.localStorage
			: null;
	} catch {
		return null;
	}
}

function sanitizePositive(value: unknown): number | null {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
	return value;
}

function sanitizeLowQuotaPercent(value: unknown): number | null {
	const positive = sanitizePositive(value);
	return positive === null ? null : Math.min(100, Math.max(1, positive));
}

function loadConfig(): CostAlertsConfig {
	const storage = safeStorage();
	if (!storage) return { ...DEFAULT_CONFIG };
	try {
		const raw = storage.getItem(CONFIG_STORAGE_KEY);
		if (!raw) return { ...DEFAULT_CONFIG };
		const parsed = JSON.parse(raw) as Partial<CostAlertsConfig>;
		return {
			enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_CONFIG.enabled,
			sessionUsdLimit: sanitizePositive(parsed.sessionUsdLimit),
			dailyUsdLimit: sanitizePositive(parsed.dailyUsdLimit),
			lowQuotaPercent:
				parsed.lowQuotaPercent === null
					? null
					: (sanitizeLowQuotaPercent(parsed.lowQuotaPercent) ?? DEFAULT_CONFIG.lowQuotaPercent),
		};
	} catch {
		return { ...DEFAULT_CONFIG };
	}
}

function persistConfig(config: CostAlertsConfig): void {
	const storage = safeStorage();
	if (!storage) return;
	try {
		storage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
	} catch {
		// Ignore storage quota errors.
	}
}

let memoryDailySpend: DailySpendRecord = { day: todayKey(), totalUsd: 0 };

function loadDailySpend(now = Date.now()): DailySpendRecord {
	const day = todayKey(now);
	const storage = safeStorage();
	if (!storage) {
		if (memoryDailySpend.day !== day) memoryDailySpend = { day, totalUsd: 0 };
		return { ...memoryDailySpend };
	}
	try {
		const raw = storage.getItem(DAILY_STORAGE_KEY);
		if (!raw) {
			memoryDailySpend = { day, totalUsd: 0 };
			return { day, totalUsd: 0 };
		}
		const parsed = JSON.parse(raw) as Partial<DailySpendRecord>;
		if (parsed.day !== day) {
			memoryDailySpend = { day, totalUsd: 0 };
			return { day, totalUsd: 0 };
		}
		const record = {
			day,
			totalUsd:
				typeof parsed.totalUsd === "number" && Number.isFinite(parsed.totalUsd) && parsed.totalUsd > 0
					? parsed.totalUsd
					: 0,
		};
		memoryDailySpend = record;
		return { ...record };
	} catch {
		if (memoryDailySpend.day !== day) memoryDailySpend = { day, totalUsd: 0 };
		return { ...memoryDailySpend };
	}
}

function persistDailySpend(record: DailySpendRecord): void {
	memoryDailySpend = { ...record };
	const storage = safeStorage();
	if (!storage) return;
	try {
		storage.setItem(DAILY_STORAGE_KEY, JSON.stringify(record));
	} catch {
		// Ignore storage quota errors.
	}
}

const firedAlertKeys = new Set<string>();

interface CostAlertsState extends CostAlertsConfig {
	dailySpendUsd: number;
	setConfig: (patch: Partial<CostAlertsConfig>) => void;
	recordDailySpend: (turnCostUsd: number, now?: number) => number;
	refreshDailySpend: (now?: number) => number;
	resetFired: () => void;
}

const initialConfig = loadConfig();
const initialDaily = loadDailySpend();

function clearFiredByPrefix(prefix: string): void {
	for (const key of Array.from(firedAlertKeys)) {
		if (key.startsWith(prefix)) firedAlertKeys.delete(key);
	}
}

export const useCostAlertsStore = create<CostAlertsState>()((set, get) => ({
	...initialConfig,
	dailySpendUsd: initialDaily.totalUsd,
	setConfig: patch => {
		const current = get();
		const nextLowQuota =
			patch.lowQuotaPercent !== undefined
				? patch.lowQuotaPercent === null
					? null
					: (() => {
							const positive = sanitizePositive(patch.lowQuotaPercent);
							return positive === null ? null : Math.min(100, Math.max(1, positive));
						})()
				: current.lowQuotaPercent;
		const next: CostAlertsConfig = {
			enabled: patch.enabled ?? current.enabled,
			sessionUsdLimit:
				patch.sessionUsdLimit !== undefined ? sanitizePositive(patch.sessionUsdLimit) : current.sessionUsdLimit,
			dailyUsdLimit:
				patch.dailyUsdLimit !== undefined ? sanitizePositive(patch.dailyUsdLimit) : current.dailyUsdLimit,
			lowQuotaPercent: nextLowQuota,
		};
		persistConfig(next);
		if (next.sessionUsdLimit !== current.sessionUsdLimit) clearFiredByPrefix("session:");
		if (next.dailyUsdLimit !== current.dailyUsdLimit) clearFiredByPrefix("daily:");
		if (next.lowQuotaPercent !== current.lowQuotaPercent) clearFiredByPrefix("quota:");
		set(next);
	},
	recordDailySpend: (turnCostUsd, now = Date.now()) => {
		const record = loadDailySpend(now);
		if (Number.isFinite(turnCostUsd) && turnCostUsd > 0) {
			record.totalUsd = Number((record.totalUsd + turnCostUsd).toFixed(6));
			persistDailySpend(record);
		}
		if (get().dailySpendUsd !== record.totalUsd) set({ dailySpendUsd: record.totalUsd });
		return record.totalUsd;
	},
	refreshDailySpend: (now = Date.now()) => {
		const record = loadDailySpend(now);
		if (get().dailySpendUsd !== record.totalUsd) set({ dailySpendUsd: record.totalUsd });
		return record.totalUsd;
	},
	resetFired: () => {
		firedAlertKeys.clear();
		memoryDailySpend = { day: todayKey(), totalUsd: 0 };
		const storage = safeStorage();
		if (storage) {
			try {
				storage.removeItem(DAILY_STORAGE_KEY);
			} catch {
				// Ignore storage errors.
			}
		}
		set({ dailySpendUsd: 0 });
	},
}));

/** Evaluate session & daily spend alerts after a turn or stats refresh. */
export function evaluateSessionCostAlert(params: {
	sessionKey: string;
	sessionCostUsd: number;
	turnCostUsd?: number;
	tabId?: string;
	now?: number;
}): void {
	const state = useCostAlertsStore.getState();
	const sessionCost = Number.isFinite(params.sessionCostUsd) && params.sessionCostUsd > 0 ? params.sessionCostUsd : 0;
	const turnCost =
		params.turnCostUsd !== undefined
			? Number.isFinite(params.turnCostUsd) && params.turnCostUsd > 0
				? params.turnCostUsd
				: 0
			: sessionCost;
	if (sessionCost <= 0 && turnCost <= 0) return;
	const dailyTotal = state.recordDailySpend(turnCost, params.now);
	if (!state.enabled) return;

	if (state.sessionUsdLimit !== null && sessionCost >= state.sessionUsdLimit) {
		const key = `session:${params.sessionKey}:${state.sessionUsdLimit}`;
		if (!firedAlertKeys.has(key)) {
			firedAlertKeys.add(key);
			const title = translate("usage.alerts.sessionTriggeredTitle");
			const body = translate("usage.alerts.sessionTriggeredBody", {
				spent: formatCost(sessionCost),
				limit: formatCost(state.sessionUsdLimit),
			});
			toast({ variant: "warning", title, message: body });
			useNotificationsStore.getState().push({
				kind: "cost",
				tone: "warning",
				title,
				body,
				tabId: params.tabId,
				openUsage: !params.tabId,
			});
		}
	}

	if (state.dailyUsdLimit !== null && dailyTotal >= state.dailyUsdLimit) {
		const day = todayKey(params.now);
		const key = `daily:${day}:${state.dailyUsdLimit}`;
		if (!firedAlertKeys.has(key)) {
			firedAlertKeys.add(key);
			const title = translate("usage.alerts.dailyTriggeredTitle");
			const body = translate("usage.alerts.dailyTriggeredBody", {
				spent: formatCost(dailyTotal),
				limit: formatCost(state.dailyUsdLimit),
			});
			toast({ variant: "warning", title, message: body });
			useNotificationsStore.getState().push({
				kind: "cost",
				tone: "warning",
				title,
				body,
				openUsage: true,
			});
		}
	}
}

/** Evaluate low-quota alerts whenever fresh provider reports arrive. */
export function evaluateQuotaAlerts(reports: UsageReport[]): void {
	const state = useCostAlertsStore.getState();
	if (!state.enabled || state.lowQuotaPercent === null) return;
	const threshold = state.lowQuotaPercent / 100;
	for (const report of reports) {
		const accountScope = report.account ?? "";
		const orgScope =
			typeof report.metadata?.organization === "string"
				? report.metadata.organization
				: typeof report.metadata?.org === "string"
					? report.metadata.org
					: "";
		for (const limit of report.limits ?? []) {
			const remaining = limitRemainingFraction(limit);
			if (remaining === undefined || remaining > threshold) continue;
			const key = `quota:${report.provider}:${accountScope}:${orgScope}:${limit.id}:${state.lowQuotaPercent}:${limit.resetsAt ?? 0}`;
			if (firedAlertKeys.has(key)) continue;
			firedAlertKeys.add(key);
			const percent = Math.max(0, Math.round(remaining * 100));
			const title = translate("usage.alerts.quotaTriggeredTitle", { provider: report.provider });
			const body = translate("usage.alerts.quotaTriggeredBody", {
				label: limit.label,
				percent,
			});
			toast({ variant: "warning", title, message: body });
			useNotificationsStore.getState().push({
				kind: "quota",
				tone: remaining <= 0 ? "error" : "warning",
				title,
				body,
				openUsage: true,
			});
		}
	}
}
