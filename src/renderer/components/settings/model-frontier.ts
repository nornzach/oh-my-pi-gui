/**
 * Price-vs-Intelligence frontier math for ModelCompare.
 * Mirrors Core's `model-frontier.ts`: blended 3:1 price ($/1M tokens =
 * `(3 * input + output) / 4`), intelligence score (`int`), and upper-left
 * Pareto frontier (higher intelligence at lower or equal price).
 */

export interface FrontierRowInput {
	key: string;
	provider: string;
	providerName: string;
	id: string;
	name: string | null;
	costIn: number | null;
	costOut: number | null;
	pricingStatus?: "fixed" | "free" | "included" | "variable" | "unknown";
	intelligence: number | null;
	tps: number | null;
	hasRole: boolean;
	isCurrent: boolean;
	blocked?: "disabled" | "no-auth" | null;
}

export interface FrontierPoint {
	rowKey: string;
	provider: string;
	providerName: string;
	id: string;
	label: string;
	/** Blended 3:1 price per 1M tokens ($/M). Strictly positive for log-scale plotting. */
	blendedPrice: number;
	pricingStatus?: "fixed" | "free" | "included" | "variable" | "unknown";
	intelligence: number;
	tps: number | null;
	hasRole: boolean;
	isCurrent: boolean;
	blocked: "disabled" | "no-auth" | null;
	onFrontier: boolean;
}

export interface FrontierModelData {
	points: FrontierPoint[];
	/** Upper-left Pareto frontier sorted by ascending blendedPrice. */
	frontier: FrontierPoint[];
	/** Count of visible rows omitted because intelligence or positive price was missing. */
	omittedCount: number;
}

/** 3:1 input:output blended price ($/1M tokens), matching Core's frontier metric. */
export function blendedModelPrice(costIn: number | null, costOut: number | null): number | null {
	if (costIn === null || costOut === null) return null;
	if (!Number.isFinite(costIn) || !Number.isFinite(costOut)) return null;
	const blended = (3 * costIn + costOut) / 4;
	return Number.isFinite(blended) && blended > 0 ? blended : null;
}

/** Compute plottable points and their upper-left Pareto frontier (cheaper + smarter). */
export function buildFrontierData(rows: readonly FrontierRowInput[]): FrontierModelData {
	const raw: Omit<FrontierPoint, "onFrontier">[] = [];
	let omittedCount = 0;
	for (const row of rows) {
		const price = blendedModelPrice(row.costIn, row.costOut);
		const intelligence =
			row.intelligence !== null && Number.isFinite(row.intelligence) && row.intelligence > 0
				? row.intelligence
				: null;
		if (price === null || intelligence === null) {
			omittedCount++;
			continue;
		}
		raw.push({
			rowKey: row.key,
			provider: row.provider,
			providerName: row.providerName,
			id: row.id,
			label: row.name ?? row.id,
			blendedPrice: price,
			...(row.pricingStatus ? { pricingStatus: row.pricingStatus } : {}),
			intelligence,
			tps: row.tps,
			hasRole: row.hasRole,
			isCurrent: row.isCurrent,
			blocked: row.blocked ?? null,
		});
	}

	// Sort by price ascending, breaking ties by intelligence descending so a
	// strictly smarter model at the same price wins the frontier immediately.
	const sorted = [...raw].sort(
		(a, b) => a.blendedPrice - b.blendedPrice || b.intelligence - a.intelligence || a.rowKey.localeCompare(b.rowKey),
	);

	const frontierKeys = new Set<string>();
	let bestIntelligence = -Infinity;
	for (const point of sorted) {
		if (point.intelligence > bestIntelligence) {
			bestIntelligence = point.intelligence;
			frontierKeys.add(point.rowKey);
		}
	}

	const points: FrontierPoint[] = sorted.map(point => ({
		...point,
		onFrontier: frontierKeys.has(point.rowKey),
	}));
	const frontier = points.filter(point => point.onFrontier);
	return { points, frontier, omittedCount };
}
