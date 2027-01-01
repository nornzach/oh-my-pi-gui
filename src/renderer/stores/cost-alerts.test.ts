import { beforeEach, describe, expect, it } from "vitest";
import type { UsageReport } from "../../shared/rpc-types";
import {
	evaluateBotRunCostAlert,
	evaluateQuotaAlerts,
	evaluateSessionCostAlert,
	recordWorkspaceBudgetAlert,
	useCostAlertsStore,
} from "./cost-alerts";
import { useNotificationsStore } from "./notifications";
import { useToastStore } from "./toast";

describe("cost-alerts & notifications stores", () => {
	beforeEach(() => {
		try {
			globalThis.localStorage?.clear?.();
		} catch {
			// Ignore when localStorage is unavailable.
		}
		useCostAlertsStore.getState().setConfig({
			enabled: true,
			sessionUsdLimit: 2,
			dailyUsdLimit: 5,
			lowQuotaPercent: 20,
		});
		useCostAlertsStore.getState().resetFired();
		useCostAlertsStore.getState().refreshDailySpend();
		useNotificationsStore.getState().reset();
		useToastStore.setState({ toasts: [] });
	});

	it("fires session spend alert once per threshold breach and tracks per-turn daily spend without historical double-counting", () => {
		const day1 = new Date(2026, 4, 10, 23, 55, 0).getTime();
		const day2 = new Date(2026, 4, 11, 0, 5, 0).getTime();

		evaluateSessionCostAlert({
			sessionKey: "s-1",
			sessionCostUsd: 1.5,
			turnCostUsd: 1.5,
			tabId: "tab-1",
			now: day1,
		});
		expect(useNotificationsStore.getState().items).toHaveLength(0);
		expect(useCostAlertsStore.getState().dailySpendUsd).toBe(1.5);

		evaluateSessionCostAlert({
			sessionKey: "s-1",
			sessionCostUsd: 2.25,
			turnCostUsd: 0.75,
			tabId: "tab-1",
			now: day1 + 1000,
		});
		expect(useNotificationsStore.getState().items).toHaveLength(1);
		expect(useNotificationsStore.getState().items[0]?.kind).toBe("cost");
		expect(useNotificationsStore.getState().items[0]?.tabId).toBe("tab-1");
		expect(useCostAlertsStore.getState().dailySpendUsd).toBe(2.25);

		// Repeated evaluation at higher cost for the same threshold does not spam duplicate alerts.
		evaluateSessionCostAlert({
			sessionKey: "s-1",
			sessionCostUsd: 2.8,
			turnCostUsd: 0.55,
			tabId: "tab-1",
			now: day1 + 2000,
		});
		expect(useNotificationsStore.getState().items).toHaveLength(1);

		// After midnight, a $0.30 turn on a $10 historical session only adds $0.30 to the new day's spend.
		evaluateSessionCostAlert({
			sessionKey: "s-old",
			sessionCostUsd: 10.3,
			turnCostUsd: 0.3,
			tabId: "tab-1",
			now: day2,
		});
		expect(useCostAlertsStore.getState().dailySpendUsd).toBe(0.3);
	});

	it("fires quota alerts independently per account and allows disabling lowQuotaPercent", () => {
		const reportA: UsageReport = {
			provider: "anthropic",
			account: "work@example.com",
			fetchedAt: Date.now(),
			limits: [
				{ id: "5h", label: "5-hour window", remainingFraction: 0.12, resetsAt: 999_000 },
				{ id: "7d", label: "Weekly", remainingFraction: 0.65, resetsAt: 999_000 },
			],
		};
		const reportB: UsageReport = {
			provider: "anthropic",
			account: "personal@example.com",
			fetchedAt: Date.now(),
			limits: [{ id: "5h", label: "5-hour window", remainingFraction: 0.08, resetsAt: 999_000 }],
		};

		evaluateQuotaAlerts([reportA, reportB]);
		const items = useNotificationsStore.getState().items;
		expect(items).toHaveLength(2);
		expect(items[0]?.kind).toBe("quota");
		expect(items[0]?.openUsage).toBe(true);

		// Deduplicated on subsequent polls for the same reset window and accounts.
		evaluateQuotaAlerts([reportA, reportB]);
		expect(useNotificationsStore.getState().items).toHaveLength(2);

		// Setting lowQuotaPercent to 0 or null disables it instead of snapping back to 15.
		useCostAlertsStore.getState().setConfig({ lowQuotaPercent: 0 });
		expect(useCostAlertsStore.getState().lowQuotaPercent).toBeNull();
	});

	it("alerts independently for distinct organizations sharing a provider and account", () => {
		const orgA: UsageReport = {
			provider: "anthropic",
			account: "user@example.com",
			fetchedAt: Date.now(),
			metadata: { organization: "org-alpha" },
			limits: [{ id: "5h", label: "5-hour window", remainingFraction: 0.1, resetsAt: 999_000 }],
		};
		const orgB: UsageReport = {
			provider: "anthropic",
			account: "user@example.com",
			fetchedAt: Date.now(),
			metadata: { organization: "org-beta" },
			limits: [{ id: "5h", label: "5-hour window", remainingFraction: 0.05, resetsAt: 999_000 }],
		};

		evaluateQuotaAlerts([orgA, orgB]);
		expect(useNotificationsStore.getState().items).toHaveLength(2);
	});

	it("marks notifications read and clears all", () => {
		const id = useNotificationsStore.getState().push({
			kind: "turn",
			tone: "done",
			title: "Background tab finished",
			tabId: "tab-2",
		});
		expect(useNotificationsStore.getState().items[0]?.read).toBe(false);
		useNotificationsStore.getState().markRead(id);
		expect(useNotificationsStore.getState().items[0]?.read).toBe(true);
		useNotificationsStore.getState().clearAll();
		expect(useNotificationsStore.getState().items).toHaveLength(0);
	});

	it("F-26: feeds settled bot run costs into shared daily spend with runId dedupe and shared daily alert threshold", () => {
		const day = new Date(2026, 4, 12, 14, 0, 0).getTime();

		evaluateSessionCostAlert({
			sessionKey: "s-coding",
			sessionCostUsd: 1.0,
			turnCostUsd: 3.0,
			tabId: "tab-1",
			now: day,
		});
		expect(useCostAlertsStore.getState().dailySpendUsd).toBe(3.0);
		expect(useNotificationsStore.getState().items).toHaveLength(0);

		// Settled bot run pushes combined daily spend from $3.00 -> $5.40, crossing the $5 daily limit!
		evaluateBotRunCostAlert({
			runId: "bot-run-1",
			botId: "chief",
			botName: "Chief",
			costUsd: 2.4,
			now: day + 1000,
		});
		expect(useCostAlertsStore.getState().dailySpendUsd).toBe(5.4);
		expect(useNotificationsStore.getState().items).toHaveLength(1);
		expect(useNotificationsStore.getState().items[0]?.kind).toBe("cost");

		// Duplicate runId from foreground/background replay must NOT double-count spend!
		evaluateBotRunCostAlert({
			runId: "bot-run-1",
			botId: "chief",
			botName: "Chief",
			costUsd: 2.4,
			now: day + 2000,
		});
		expect(useCostAlertsStore.getState().dailySpendUsd).toBe(5.4);

		// Additional coding turn on same day does NOT re-fire the daily threshold alert.
		evaluateSessionCostAlert({
			sessionKey: "s-coding-2",
			sessionCostUsd: 0.5,
			turnCostUsd: 0.5,
			tabId: "tab-2",
			now: day + 3000,
		});
		expect(useCostAlertsStore.getState().dailySpendUsd).toBe(5.9);
		expect(useNotificationsStore.getState().items).toHaveLength(1);
	});

	it("F-26: deduplicates workspace/bot budget.alert threshold and cap-exceeded notifications", () => {
		const at = new Date(2026, 4, 12, 15, 0, 0).getTime();
		expect(
			recordWorkspaceBudgetAlert({
				scope: "workspace",
				period: "daily",
				spentUsd: 8.1,
				capUsd: 10,
				thresholdPercent: 80,
				exceeded: false,
				at,
			}),
		).toBe(true);
		expect(
			recordWorkspaceBudgetAlert({
				scope: "workspace",
				period: "daily",
				spentUsd: 8.5,
				capUsd: 10,
				thresholdPercent: 80,
				exceeded: false,
				at: at + 5_000,
			}),
		).toBe(false);
		expect(
			recordWorkspaceBudgetAlert({
				scope: "workspace",
				period: "daily",
				spentUsd: 10.2,
				capUsd: 10,
				thresholdPercent: 100,
				exceeded: true,
				at: at + 10_000,
			}),
		).toBe(true);

		const items = useNotificationsStore.getState().items;
		expect(items).toHaveLength(2);
		expect(items[0]?.tone).toBe("error");
		expect(items[1]?.tone).toBe("warning");
	});
});
