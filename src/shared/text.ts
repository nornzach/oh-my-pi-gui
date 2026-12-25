/** Cut the middle of text longer than `max` characters, keeping both ends around "…". */
export function truncateMiddle(text: string, max: number): string {
	if (max <= 0) return "";
	if (text.length <= max) return text;
	if (max === 1) return "…";
	const keep = Math.floor((max - 1) / 2);
	if (keep <= 0) return `${text.slice(0, max - 1)}…`;
	return `${text.slice(0, keep)}…${text.slice(-keep)}`;
}
