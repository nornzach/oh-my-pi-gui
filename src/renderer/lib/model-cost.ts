/** "$3" / "$0.15" / "$75" — trims insignificant zeros. */
export function formatCost(perMillion: number): string {
	const raw =
		perMillion >= 100 ? perMillion.toFixed(0) : perMillion >= 1 ? perMillion.toFixed(2) : perMillion.toFixed(3);
	const trimmed = raw.includes(".") ? raw.replace(/0+$/, "").replace(/\.$/, "") : raw;
	return `$${trimmed}`;
}
