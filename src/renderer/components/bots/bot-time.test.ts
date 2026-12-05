import { describe, expect, it } from "vitest";
import {
	formatBotDateDivider,
	formatBotExactDateTime,
	formatBotMessageTimestamp,
	formatBotRosterTime,
	isSameCalendarDay,
	MESSAGE_GROUP_BREAK_MS,
	shouldBreakMessageGroup,
	shouldShowTimeGapDivider,
	TIME_GAP_DIVIDER_MS,
} from "./bot-time";

const labels = {
	today: "今天",
	yesterday: "昨天",
	justNow: "刚刚",
	minutesAgo: (count: number) => `${count}分钟前`,
};

describe("bot-time", () => {
	const now = new Date(2026, 11, 5, 14, 30, 0).getTime();

	it("breaks message groups across calendar days or 5+ minute gaps", () => {
		const prev = new Date(2026, 11, 5, 14, 0, 0).getTime();
		expect(shouldBreakMessageGroup(undefined, prev)).toBe(true);
		expect(shouldBreakMessageGroup(prev, prev + MESSAGE_GROUP_BREAK_MS - 1_000)).toBe(false);
		expect(shouldBreakMessageGroup(prev, prev + MESSAGE_GROUP_BREAK_MS)).toBe(true);

		const lateYesterday = new Date(2026, 11, 4, 23, 59, 0).getTime();
		const earlyToday = new Date(2026, 11, 5, 0, 1, 0).getTime();
		expect(isSameCalendarDay(lateYesterday, earlyToday)).toBe(false);
		expect(shouldBreakMessageGroup(lateYesterday, earlyToday)).toBe(true);
	});

	it("shows time-gap divider only for same-day gaps of 15+ minutes", () => {
		const prev = new Date(2026, 11, 5, 13, 0, 0).getTime();
		expect(shouldShowTimeGapDivider(undefined, prev)).toBe(false);
		expect(shouldShowTimeGapDivider(prev, prev + TIME_GAP_DIVIDER_MS - 1_000)).toBe(false);
		expect(shouldShowTimeGapDivider(prev, prev + TIME_GAP_DIVIDER_MS)).toBe(true);

		const yesterday = new Date(2026, 11, 4, 13, 0, 0).getTime();
		expect(shouldShowTimeGapDivider(yesterday, prev)).toBe(false);
	});

	it("formats date-aware message timestamps and exact tooltips", () => {
		expect(formatBotMessageTimestamp(now - 20_000, now, labels)).toBe("刚刚");
		// Brand-new message arriving between 60s clock ticks should also render as Just now (no backwards flip)
		expect(formatBotMessageTimestamp(now + 25_000, now, labels)).toBe("刚刚");
		expect(formatBotRosterTime(now + 25_000, now, labels)).toBe("刚刚");
		expect(formatBotMessageTimestamp(new Date(2026, 11, 5, 9, 5, 0).getTime(), now, labels)).toBe("09:05");
		expect(formatBotMessageTimestamp(new Date(2026, 11, 4, 18, 42, 0).getTime(), now, labels)).toBe("昨天 18:42");
		expect(formatBotMessageTimestamp(new Date(2026, 11, 1, 8, 7, 0).getTime(), now, labels)).toBe("12/01 08:07");
		expect(formatBotMessageTimestamp(new Date(2025, 11, 1, 8, 7, 0).getTime(), now, labels)).toBe("2025/12/01 08:07");
		expect(formatBotExactDateTime(new Date(2026, 11, 5, 9, 5, 3).getTime())).toBe("2026-12-05 09:05:03");
	});

	it("formats date dividers and roster recency labels", () => {
		expect(formatBotDateDivider(now - 60_000, now, "zh-CN", labels)).toBe("今天");
		expect(formatBotDateDivider(new Date(2026, 11, 4, 10, 0, 0).getTime(), now, "zh-CN", labels)).toBe("昨天");
		expect(formatBotDateDivider(new Date(2026, 10, 20, 10, 0, 0).getTime(), now, "zh-CN", labels)).toContain("20");

		expect(formatBotRosterTime(now - 10_000, now, labels)).toBe("刚刚");
		expect(formatBotRosterTime(now - 12 * 60_000, now, labels)).toBe("12分钟前");
		expect(formatBotRosterTime(new Date(2026, 11, 5, 9, 5, 0).getTime(), now, labels)).toBe("09:05");
		expect(formatBotRosterTime(new Date(2026, 11, 4, 18, 0, 0).getTime(), now, labels)).toBe("昨天");
		expect(formatBotRosterTime(new Date(2026, 11, 1, 18, 0, 0).getTime(), now, labels)).toBe("12/1");
	});
});
