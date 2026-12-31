/**
 * Which quota rows the tray menu and the sidebar strip show first. A wrong rank
 * hides the provider nearest its limit behind "More quotas", or reorders rows
 * between readings so they jump while being read.
 */
import { describe, expect, it } from "vitest";
import type { TrayQuota, TrayQuotaLimit } from "./ipc-types";
import { fullestWindow, quotaLevel, quotaPercentText, remainingQuotaFraction, splitQuotaRows } from "./quotas";

const window = (name: string, fraction: number, exhausted = false, limits: TrayQuotaLimit[] = []) => ({
	window: name,
	fraction,
	exhausted,
	limits,
});

describe("quota ranking", () => {
	it("rings the used-up window before a fuller one, on the Usage window's thresholds", () => {
		expect(fullestWindow({ name: "Claude", windows: [window("5h", 0.42), window("7d", 0.6)] })?.window).toBe("7d");
		expect(fullestWindow({ name: "Go", windows: [window("5h", 0.92), window("wk", 0.5, true)] })?.window).toBe("wk");
		expect(
			[window("5h", 0.74), window("5h", 0.75), window("5h", 0.9), window("5h", 0.2, true)].map(quotaLevel),
		).toEqual(["ok", "warning", "critical", "critical"]);
	});

	it("excludes media-only 30d windows from fullestWindow and urgency ranking when chat windows exist", () => {
		const stencil: TrayQuota = {
			name: "Stencil",
			windows: [
				window("5h", 0.15, false, [{ label: "omp pass", fraction: 0.15, exhausted: false }]),
				window("wk", 0.35, false, [{ label: "omp pass", fraction: 0.35, exhausted: false }]),
				window("30d", 1, true, [{ label: "omp pass media", fraction: 1, exhausted: true }]),
			],
		};

		const chosen = fullestWindow(stencil);
		expect(chosen?.window).toBe("wk");
		expect(chosen?.exhausted).toBe(false);
		expect(chosen ? quotaLevel(chosen) : undefined).toBe("ok");

		const rows: TrayQuota[] = [
			{ name: "Claude", windows: [window("5h", 0.8)] },
			stencil,
			{ name: "Codex", windows: [window("5h", 0.6)] },
		];
		const { top, more } = splitQuotaRows(rows, 2);
		expect(top.map(quota => quota.name)).toEqual(["Claude", "Codex"]);
		expect(more.map(quota => quota.name)).toEqual(["Stencil"]);
	});

	it("falls back to media-only windows when a provider has no non-media windows", () => {
		const mediaOnly: TrayQuota = {
			name: "MediaHost",
			windows: [window("30d", 1, true, [{ label: "omp pass media", fraction: 1, exhausted: true }])],
		};
		const chosen = fullestWindow(mediaOnly);
		expect(chosen?.window).toBe("30d");
		expect(chosen?.exhausted).toBe(true);
		expect(chosen ? quotaLevel(chosen) : undefined).toBe("critical");
	});

	it("keeps a window in primary ranking when it mixes non-media and media limits", () => {
		const mixed: TrayQuota = {
			name: "Mixed",
			windows: [
				window("5h", 0.2, false, [{ label: "chat", fraction: 0.2, exhausted: false }]),
				window("30d", 1, true, [
					{ label: "plan", fraction: 1, exhausted: true },
					{ label: "plan media", fraction: 1, exhausted: true },
				]),
			],
		};
		expect(fullestWindow(mixed)?.window).toBe("30d");
	});

	it("shows the rows nearest a limit, ties to the earlier, both parts in provider order", () => {
		const row = (name: string, fraction: number, exhausted = false): TrayQuota => ({
			name,
			windows: [window("5h", fraction, exhausted)],
		});
		const rows = [
			row("A", 0.6),
			row("B", 0.93),
			row("C", 0.8),
			row("D", 0.3),
			row("E", 0.1, true),
			row("F", 0.55),
			row("G", 0.7),
			row("H", 0.6),
		];
		const { top, more } = splitQuotaRows(rows, 5);
		expect(top.map(quota => quota.name)).toEqual(["A", "B", "C", "E", "G"]);
		expect(more.map(quota => quota.name)).toEqual(["D", "F", "H"]);
		expect(splitQuotaRows(rows.slice(0, 5), 5)).toEqual({ top: rows.slice(0, 5), more: [] });
	});

	it("handles NaN/non-finite fractions and non-positive shown limits without producing NaN", () => {
		expect(fullestWindow({ name: "Bad", windows: [window("5h", Number.NaN), window("7d", 0.4)] })?.window).toBe("7d");
		expect(quotaPercentText(Number.NaN)).toBe("0%");
		expect(quotaPercentText(-0.2)).toBe("0%");
		expect(remainingQuotaFraction(Number.NaN)).toBe(0);
		expect(quotaLevel(window("5h", Number.NaN))).toBe("ok");
		const rows: TrayQuota[] = [{ name: "A", windows: [window("5h", 0.5)] }];
		expect(splitQuotaRows(rows, 0)).toEqual({ top: [], more: rows });
	});
});
