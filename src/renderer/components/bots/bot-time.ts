export const MESSAGE_GROUP_BREAK_MS = 5 * 60_000;
export const TIME_GAP_DIVIDER_MS = 15 * 60_000;

export interface BotTimeLabels {
	today: string;
	yesterday: string;
	justNow: string;
	minutesAgo: (count: number) => string;
}

function pad2(n: number): string {
	return String(n).padStart(2, "0");
}

function startOfLocalDay(ts: number): number {
	const d = new Date(ts);
	return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function isSameCalendarDay(a: number, b: number): boolean {
	return startOfLocalDay(a) === startOfLocalDay(b);
}

export function isYesterday(ts: number, now: number): boolean {
	const d = new Date(now);
	const yesterday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1).getTime();
	return startOfLocalDay(ts) === yesterday;
}

export function shouldBreakMessageGroup(prevTs: number | undefined, nextTs: number): boolean {
	if (prevTs === undefined) return true;
	if (!isSameCalendarDay(prevTs, nextTs)) return true;
	return Math.abs(nextTs - prevTs) >= MESSAGE_GROUP_BREAK_MS;
}

export function shouldShowTimeGapDivider(prevTs: number | undefined, nextTs: number): boolean {
	if (prevTs === undefined) return false;
	if (!isSameCalendarDay(prevTs, nextTs)) return false;
	return nextTs - prevTs >= TIME_GAP_DIVIDER_MS;
}

export function formatClockTime(ts: number): string {
	const d = new Date(ts);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function formatBotExactDateTime(ts: number): string {
	const d = new Date(ts);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

const dateDividerFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getDateDividerFormatter(locale: string, sameYear: boolean): Intl.DateTimeFormat {
	const key = `${locale}|${sameYear ? "1" : "0"}`;
	let formatter = dateDividerFormatterCache.get(key);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat(locale, {
			...(sameYear ? {} : { year: "numeric" }),
			month: "short",
			day: "numeric",
		});
		if (dateDividerFormatterCache.size > 32) dateDividerFormatterCache.clear();
		dateDividerFormatterCache.set(key, formatter);
	}
	return formatter;
}

export function formatBotDateDivider(
	ts: number,
	now: number,
	locale: string,
	labels: Pick<BotTimeLabels, "today" | "yesterday">,
): string {
	if (isSameCalendarDay(ts, now)) return labels.today;
	if (isYesterday(ts, now)) return labels.yesterday;
	const d = new Date(ts);
	const nowDate = new Date(now);
	const sameYear = d.getFullYear() === nowDate.getFullYear();
	try {
		return getDateDividerFormatter(locale, sameYear).format(d);
	} catch {
		return sameYear
			? `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`
			: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
	}
}

export function formatBotMessageTimestamp(
	ts: number,
	now: number,
	labels: Pick<BotTimeLabels, "yesterday" | "justNow">,
): string {
	const diff = now - ts;
	if (diff > -65_000 && diff < 60_000) return labels.justNow;
	const clock = formatClockTime(ts);
	if (isSameCalendarDay(ts, now)) return clock;
	if (isYesterday(ts, now)) return `${labels.yesterday} ${clock}`;
	const d = new Date(ts);
	const nowDate = new Date(now);
	if (d.getFullYear() === nowDate.getFullYear()) {
		return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${clock}`;
	}
	return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${clock}`;
}

export function formatBotRosterTime(ts: number, now: number, labels: BotTimeLabels): string {
	const diff = now - ts;
	if (diff > -65_000 && diff < 60_000) return labels.justNow;
	if (diff >= 0 && diff < 60 * 60_000 && isSameCalendarDay(ts, now)) {
		return labels.minutesAgo(Math.max(1, Math.floor(diff / 60_000)));
	}
	if (isSameCalendarDay(ts, now)) return formatClockTime(ts);
	if (isYesterday(ts, now)) return labels.yesterday;
	const d = new Date(ts);
	const nowDate = new Date(now);
	if (d.getFullYear() === nowDate.getFullYear()) {
		return `${d.getMonth() + 1}/${d.getDate()}`;
	}
	return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
}
