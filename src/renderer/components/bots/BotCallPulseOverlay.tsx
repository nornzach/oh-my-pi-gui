import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BotCrossCallLink } from "../../../shared/bot-protocol";

export interface BotCallPulseOverlayProps {
	containerRef: RefObject<HTMLDivElement | null>;
	links: readonly BotCrossCallLink[];
	/** Changes whenever expanded hosts, sort order, or visible rows change so anchor coordinates re-measure. */
	layoutVersion: string;
}

interface RawMeasuredLink {
	id: string;
	sourceKey: string;
	hostNode: Element | null;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	crossMachine: boolean;
	state: "active" | "fading";
	label: string | null;
}

interface VisibleCardAnchor {
	y: number;
	edgeX: number;
	hostNode: Element | null;
}

interface MeasuredBranch {
	id: string;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	spineX: number;
	branchIndex: number;
	branchCount: number;
	crossMachine: boolean;
	state: "active" | "fading";
	label: string | null;
}

interface MeasuredBusGroup {
	key: string;
	crossMachine: boolean;
	laneIndex: number;
	spineX: number;
	x1: number;
	y1: number;
	allFading: boolean;
	branches: MeasuredBranch[];
}

const MAX_INTRA_HOST_ARCS_PER_SOURCE = 6;
const CORNER_RADIUS = 5;
const INTRA_LANE_STEP = 5.5;
const CROSS_COLLAPSED_BASE = 2.0;
const CROSS_COLLAPSED_STEP = 3.2;
const CROSS_EXPANDED_BASE = 3.0;
const CROSS_EXPANDED_STEP = 4.0;
const CROSS_CARD_CLEARANCE = 2.1;
const CROSS_INTRA_BAND_GAP = 3.5;
const SPINE_CARD_GAP = 6.5;

function escapeAttr(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\r/g, "\\d ")
		.replace(/\n/g, "\\a ")
		.replace(/\f/g, "\\c ");
}

function safeQueryAnchor(container: HTMLElement, selector: string): HTMLElement | null {
	try {
		return container.querySelector<HTMLElement>(selector);
	} catch {
		return null;
	}
}

function findAnchorElement(
	container: HTMLElement,
	hostKey: string,
	options: {
		botId?: string | null;
		botName?: string | null;
		groupId?: string | null;
		allowHostFallback: boolean;
	},
): HTMLElement | null {
	const { botId, botName, groupId, allowHostFallback } = options;
	if (groupId) {
		const byGroup = safeQueryAnchor(container, `[data-group-anchor="${escapeAttr(`${hostKey}:${groupId}`)}"]`);
		if (byGroup) return byGroup;
	}
	if (botId) {
		const byId = safeQueryAnchor(container, `[data-bot-anchor="${escapeAttr(`${hostKey}:${botId}`)}"]`);
		if (byId) return byId;
	}
	const norm = botName?.trim().toLowerCase() ?? "";
	if (norm) {
		const byName = safeQueryAnchor(container, `[data-bot-name-anchor="${escapeAttr(`${hostKey}:${norm}`)}"]`);
		if (byName) return byName;
	}
	// Only default to the host's Chief anchor when no specific non-Chief botId was requested.
	if (!botId && (!norm || norm === "chief" || norm === "main")) {
		const byChief = safeQueryAnchor(container, `[data-bot-chief-anchor="${escapeAttr(hostKey)}"]`);
		if (byChief) return byChief;
	}
	if (!allowHostFallback) return null;
	return safeQueryAnchor(container, `[data-host-anchor="${escapeAttr(hostKey)}"]`);
}

function resolveAnchorEdgeX(rectLeft: number, containerLeft: number, crossMachine: boolean): number {
	const relLeft = rectLeft - containerLeft;
	if (Number.isFinite(relLeft) && relLeft >= 8) {
		return Math.round(Math.max(5.5, relLeft - 2.5) * 10) / 10;
	}
	return crossMachine ? 11.5 : 16.5;
}

function measureRawLink(
	container: HTMLElement,
	containerRect: DOMRect,
	link: BotCrossCallLink,
	sourceKey: string,
): RawMeasuredLink | null {
	const fromEl = findAnchorElement(container, link.fromHostKey, {
		botId: link.fromBotId,
		botName: link.fromBotName,
		groupId: link.groupId,
		allowHostFallback: link.crossMachine,
	});
	const toEl = findAnchorElement(container, link.toHostKey, {
		botId: link.toBotId,
		botName: link.toBotName,
		allowHostFallback: link.crossMachine,
	});
	if (!fromEl || !toEl || fromEl === toEl) return null;

	const fromRect = fromEl.getBoundingClientRect();
	const toRect = toEl.getBoundingClientRect();
	if (fromRect.height === 0 || toRect.height === 0) return null;

	const y1 = Math.round((fromRect.top - containerRect.top + fromRect.height / 2) * 10) / 10;
	const y2 = Math.round((toRect.top - containerRect.top + toRect.height / 2) * 10) / 10;
	if (!Number.isFinite(y1) || !Number.isFinite(y2) || Math.abs(y2 - y1) < 4) return null;

	const x1 = resolveAnchorEdgeX(fromRect.left, containerRect.left, link.crossMachine);
	const x2 = resolveAnchorEdgeX(toRect.left, containerRect.left, link.crossMachine);

	return {
		id: link.id,
		sourceKey,
		hostNode: fromEl.closest("[data-host-node]"),
		x1,
		y1,
		x2,
		y2,
		crossMachine: link.crossMachine,
		state: link.state,
		label: link.label ?? null,
	};
}

/**
 * Assigns non-overlapping lane indices via greedy interval packing so distinct callers
 * on different hosts (disjoint vertical spans) each hug their own tree guide rail,
 * while vertically overlapping callers step onto cleanly separated columns.
 */
function assignVerticalLanes(spans: ReadonlyArray<{ minY: number; maxY: number }>): number[] {
	const laneEnds: number[] = [];
	const indexed = spans.map((span, idx) => ({ ...span, idx })).sort((a, b) => a.minY - b.minY || a.maxY - b.maxY);
	const lanes = new Array<number>(spans.length).fill(0);
	for (const item of indexed) {
		let assigned = -1;
		for (let lane = 0; lane < laneEnds.length; lane += 1) {
			if (laneEnds[lane]! + 6 <= item.minY) {
				assigned = lane;
				laneEnds[lane] = item.maxY;
				break;
			}
		}
		if (assigned === -1) {
			assigned = laneEnds.length;
			laneEnds.push(item.maxY);
		}
		lanes[item.idx] = assigned;
	}
	return lanes;
}

/**
 * Builds an orthogonal rounded-elbow path from caller edge (x1, y1) left onto vertical
 * `spineX`, along `spineX` to y2, and right around a rounded elbow to target edge (x2, y2).
 */
function buildElbowPath(x1: number, y1: number, x2: number, y2: number, spineX: number): string {
	const dy = y2 - y1;
	const dir = dy >= 0 ? 1 : -1;
	const absDy = Math.abs(dy);
	const r1 = Math.max(0.5, Math.min(CORNER_RADIUS, Math.max(0.5, x1 - spineX), absDy / 2));
	const r2 = Math.max(0.5, Math.min(CORNER_RADIUS, Math.max(0.5, x2 - spineX), absDy / 2));
	const parts: string[] = [`M ${x1.toFixed(1)} ${y1.toFixed(1)}`];
	const corner1X = spineX + r1;
	if (x1 - corner1X > 0.2) {
		parts.push(`L ${corner1X.toFixed(1)} ${y1.toFixed(1)}`);
	}
	parts.push(`Q ${spineX.toFixed(1)} ${y1.toFixed(1)} ${spineX.toFixed(1)} ${(y1 + dir * r1).toFixed(1)}`);
	const verticalEndY = y2 - dir * r2;
	if (Math.abs(verticalEndY - (y1 + dir * r1)) > 0.2) {
		parts.push(`L ${spineX.toFixed(1)} ${verticalEndY.toFixed(1)}`);
	}
	const corner2X = spineX + r2;
	parts.push(`Q ${spineX.toFixed(1)} ${y2.toFixed(1)} ${corner2X.toFixed(1)} ${y2.toFixed(1)}`);
	if (x2 - corner2X > 0.2) {
		parts.push(`L ${x2.toFixed(1)} ${y2.toFixed(1)}`);
	}
	return parts.join(" ");
}

/**
 * Builds a single deduplicated static tree path for a caller group:
 * one shared vertical spine plus one crisp horizontal/rounded tap-off per endpoint,
 * eliminating stacked line opacity when one caller fans out to many targets.
 */
function buildSharedTreeBasePath(group: MeasuredBusGroup): string {
	if (group.branches.length === 1) {
		const only = group.branches[0]!;
		return buildElbowPath(only.x1, only.y1, only.x2, only.y2, group.spineX);
	}
	const { spineX, x1, y1, branches } = group;
	const allYs = [y1, ...branches.map(b => b.y2)];
	const minY = Math.min(...allYs);
	const maxY = Math.max(...allYs);
	const totalSpan = maxY - minY;
	if (totalSpan < 2) return "";

	// Map each unique endpoint Y to its farthest right card edge so overlapping stubs are never duplicated.
	const stubMaxXByY = new Map<number, number>();
	stubMaxXByY.set(y1, x1);
	for (const b of branches) {
		const prev = stubMaxXByY.get(b.y2);
		stubMaxXByY.set(b.y2, prev === undefined ? b.x2 : Math.max(prev, b.x2));
	}

	const topX = stubMaxXByY.get(minY) ?? x1;
	const bottomX = stubMaxXByY.get(maxY) ?? x1;
	const rTop = Math.max(0.5, Math.min(CORNER_RADIUS, Math.max(0.5, topX - spineX), totalSpan / 2));
	const rBottom = Math.max(0.5, Math.min(CORNER_RADIUS, Math.max(0.5, bottomX - spineX), totalSpan / 2));

	const segments: string[] = [];
	// Continuous outer C-spine from top-most node -> vertical trunk -> bottom-most node.
	const spineParts: string[] = [`M ${topX.toFixed(1)} ${minY.toFixed(1)}`];
	if (topX - (spineX + rTop) > 0.2) {
		spineParts.push(`L ${(spineX + rTop).toFixed(1)} ${minY.toFixed(1)}`);
	}
	spineParts.push(`Q ${spineX.toFixed(1)} ${minY.toFixed(1)} ${spineX.toFixed(1)} ${(minY + rTop).toFixed(1)}`);
	if (maxY - rBottom - (minY + rTop) > 0.2) {
		spineParts.push(`L ${spineX.toFixed(1)} ${(maxY - rBottom).toFixed(1)}`);
	}
	spineParts.push(`Q ${spineX.toFixed(1)} ${maxY.toFixed(1)} ${(spineX + rBottom).toFixed(1)} ${maxY.toFixed(1)}`);
	if (bottomX - (spineX + rBottom) > 0.2) {
		spineParts.push(`L ${bottomX.toFixed(1)} ${maxY.toFixed(1)}`);
	}
	segments.push(spineParts.join(" "));

	// Clean horizontal tap-offs for every intermediate node strictly between minY and maxY.
	for (const [y, edgeX] of stubMaxXByY.entries()) {
		if (y <= minY + 0.5 || y >= maxY - 0.5) continue;
		const rTap = Math.max(
			0.5,
			Math.min(CORNER_RADIUS - 1, Math.max(0.5, edgeX - spineX), y - minY - 0.5, maxY - y - 0.5),
		);
		const tapDir = y === y1 ? 0 : y > y1 ? -1 : 1;
		if (tapDir !== 0 && rTap >= 1.5) {
			const startY = y + tapDir * rTap;
			const parts = [
				`M ${spineX.toFixed(1)} ${startY.toFixed(1)}`,
				`Q ${spineX.toFixed(1)} ${y.toFixed(1)} ${(spineX + rTap).toFixed(1)} ${y.toFixed(1)}`,
			];
			if (edgeX - (spineX + rTap) > 0.2) {
				parts.push(`L ${edgeX.toFixed(1)} ${y.toFixed(1)}`);
			}
			segments.push(parts.join(" "));
		} else {
			segments.push(`M ${spineX.toFixed(1)} ${y.toFixed(1)} L ${edgeX.toFixed(1)} ${y.toFixed(1)}`);
		}
	}

	return segments.join(" ");
}

function busGroupsEqual(a: readonly MeasuredBusGroup[], b: readonly MeasuredBusGroup[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		const ga = a[i];
		const gb = b[i];
		if (
			!ga ||
			!gb ||
			ga.key !== gb.key ||
			ga.crossMachine !== gb.crossMachine ||
			ga.laneIndex !== gb.laneIndex ||
			ga.spineX !== gb.spineX ||
			ga.x1 !== gb.x1 ||
			ga.y1 !== gb.y1 ||
			ga.allFading !== gb.allFading ||
			ga.branches.length !== gb.branches.length
		) {
			return false;
		}
		for (let j = 0; j < ga.branches.length; j += 1) {
			const ba = ga.branches[j];
			const bb = gb.branches[j];
			if (
				!ba ||
				!bb ||
				ba.id !== bb.id ||
				ba.x1 !== bb.x1 ||
				ba.y1 !== bb.y1 ||
				ba.x2 !== bb.x2 ||
				ba.y2 !== bb.y2 ||
				ba.spineX !== bb.spineX ||
				ba.branchIndex !== bb.branchIndex ||
				ba.branchCount !== bb.branchCount ||
				ba.state !== bb.state
			) {
				return false;
			}
		}
	}
	return true;
}

/**
 * Renders a clean tree-bus SVG pulse overlay along the left gutter of the roster tree.
 * Links sharing the same caller share one deduplicated vertical spine with rounded
 * orthogonal tap-offs into each target card's left edge, while vertically overlapping
 * distinct callers and cross-machine calls occupy cleanly separated columns.
 */
export function BotCallPulseOverlay({ containerRef, links, layoutVersion }: BotCallPulseOverlayProps) {
	const [groups, setGroups] = useState<MeasuredBusGroup[]>([]);
	const linksRef = useRef(links);
	linksRef.current = links;
	const measuredDuringLayoutRef = useRef(false);

	const measure = () => {
		const currentLinks = linksRef.current;
		const container = containerRef.current;
		if (!container || currentLinks.length === 0) {
			measuredDuringLayoutRef.current = Boolean(container);
			setGroups(prev => (prev.length === 0 ? prev : []));
			return;
		}
		measuredDuringLayoutRef.current = true;
		// Prioritize active links over fading ones when capping intra-host branches per source.
		const orderedLinks =
			currentLinks.length > 1
				? [...currentLinks].sort((a, b) => (a.state === b.state ? 0 : a.state === "active" ? -1 : 1))
				: currentLinks;

		const containerRect = container.getBoundingClientRect();
		const rawCrossBySource = new Map<string, RawMeasuredLink[]>();
		const rawIntraBySource = new Map<string, RawMeasuredLink[]>();

		for (const link of orderedLinks) {
			const cleanGroupId = link.groupId?.trim();
			const cleanBotId = link.fromBotId?.trim();
			const cleanBotName = link.fromBotName?.trim().toLowerCase();
			const sourceKey = `${link.fromHostKey}:${cleanGroupId ? `group:${cleanGroupId}` : cleanBotId || cleanBotName || "chief"}`;
			if (link.crossMachine) {
				const raw = measureRawLink(container, containerRect, link, sourceKey);
				if (!raw) continue;
				const bucket = rawCrossBySource.get(sourceKey) ?? [];
				bucket.push(raw);
				rawCrossBySource.set(sourceKey, bucket);
				continue;
			}
			const existing = rawIntraBySource.get(sourceKey);
			if (existing && existing.length >= MAX_INTRA_HOST_ARCS_PER_SOURCE) continue;
			const raw = measureRawLink(container, containerRect, link, sourceKey);
			if (!raw) continue;
			if (existing) {
				existing.push(raw);
			} else {
				rawIntraBySource.set(sourceKey, [raw]);
			}
		}

		// Measure visible card edges once so intra-host Depth-1/Depth-2 trunks never slice
		// through intervening Depth-0/Depth-1 cards spanning the same vertical range.
		const visibleCards: VisibleCardAnchor[] = [];
		if (rawIntraBySource.size > 0) {
			for (const el of container.querySelectorAll<HTMLElement>("[data-bot-anchor], [data-group-anchor]")) {
				const rect = el.getBoundingClientRect();
				if (rect.height === 0) continue;
				const y = Math.round((rect.top - containerRect.top + rect.height / 2) * 10) / 10;
				if (!Number.isFinite(y)) continue;
				visibleCards.push({
					y,
					edgeX: resolveAnchorEdgeX(rect.left, containerRect.left, false),
					hostNode: el.closest("[data-host-node]"),
				});
			}
		}

		const nextGroups: MeasuredBusGroup[] = [];
		const crossGroups: MeasuredBusGroup[] = [];

		// 1. Cross-machine callers occupy the outermost left accent rails with strict clearance
		//    and distinct per-lane packing in both collapsed (minCardX < 14) and expanded states.
		const crossEntries = [...rawCrossBySource.entries()];
		const crossSpans = crossEntries.map(([, items]) => {
			const ys = [items[0]!.y1, ...items.map(i => i.y2)];
			return { minY: Math.min(...ys), maxY: Math.max(...ys) };
		});
		const crossLanes = assignVerticalLanes(crossSpans);
		for (let i = 0; i < crossEntries.length; i += 1) {
			const [sourceKey, items] = crossEntries[i]!;
			const sorted = [...items].sort((a, b) => a.y2 - b.y2);
			const minCardX = Math.min(...sorted.map(item => Math.min(item.x1, item.x2)));
			const lane = crossLanes[i] ?? 0;
			const span = crossSpans[i]!;
			const isCollapsed = minCardX < 14;
			const base = isCollapsed ? CROSS_COLLAPSED_BASE : CROSS_EXPANDED_BASE;
			const step = isCollapsed ? CROSS_COLLAPSED_STEP : CROSS_EXPANDED_STEP;
			const ceiling = Math.max(1.5, minCardX - CROSS_CARD_CLEARANCE);
			let maxClusterLane = lane;
			for (let j = 0; j < crossSpans.length; j += 1) {
				const other = crossSpans[j]!;
				if (other.minY <= span.maxY + 6 && other.maxY >= span.minY - 6) {
					const otherLane = crossLanes[j] ?? 0;
					if (otherLane > maxClusterLane) maxClusterLane = otherLane;
				}
			}
			let rawSpineX: number;
			if (base + maxClusterLane * step <= ceiling) {
				rawSpineX = base + lane * step;
			} else if (maxClusterLane > 0) {
				const minFloor = Math.min(1.5, ceiling);
				const compressedStep = (ceiling - minFloor) / maxClusterLane;
				rawSpineX = minFloor + lane * compressedStep;
			} else {
				rawSpineX = Math.min(base, ceiling);
			}
			const spineX = Math.round(Math.max(1.0, Math.min(ceiling, rawSpineX)) * 10) / 10;
			const branches: MeasuredBranch[] = sorted.map((item, idx) => ({
				id: item.id,
				x1: item.x1,
				y1: item.y1,
				x2: item.x2,
				y2: item.y2,
				spineX,
				branchIndex: idx,
				branchCount: sorted.length,
				crossMachine: true,
				state: item.state,
				label: item.label,
			}));
			const group: MeasuredBusGroup = {
				key: `cross:${sourceKey}`,
				crossMachine: true,
				laneIndex: lane,
				spineX,
				x1: sorted[0]!.x1,
				y1: sorted[0]!.y1,
				allFading: sorted.every(item => item.state === "fading"),
				branches,
			};
			crossGroups.push(group);
			nextGroups.push(group);
		}

		// 2. Intra-host callers align their primary spine outside the outermost visible card
		//    in their vertical span, stepping cleanly without invading overlapping cross-machine rails.
		const intraEntries = [...rawIntraBySource.entries()];
		const intraSpans = intraEntries.map(([, items]) => {
			const ys = [items[0]!.y1, ...items.map(i => i.y2)];
			return { minY: Math.min(...ys), maxY: Math.max(...ys) };
		});
		const intraLanes = assignVerticalLanes(intraSpans);
		const placedIntra: Array<{ minY: number; maxY: number; spineX: number }> = [];
		for (let i = 0; i < intraEntries.length; i += 1) {
			const [sourceKey, items] = intraEntries[i]!;
			const sorted = [...items].sort((a, b) => a.y2 - b.y2);
			const span = intraSpans[i]!;
			const groupHostNode = sorted[0]?.hostNode ?? null;
			const minCardX = Math.min(...sorted.map(item => Math.min(item.x1, item.x2)));
			let spanMinCardX = minCardX;
			for (const card of visibleCards) {
				if (card.y < span.minY - 2 || card.y > span.maxY + 2) continue;
				if (groupHostNode && card.hostNode && card.hostNode !== groupHostNode) continue;
				if (card.edgeX < spanMinCardX) spanMinCardX = card.edgeX;
			}
			const effectiveMinCardX = Math.min(minCardX, spanMinCardX);
			const lane = intraLanes[i] ?? 0;

			let maxOverlappingCrossSpineX: number | null = null;
			for (let c = 0; c < crossGroups.length; c += 1) {
				const crossSpan = crossSpans[c]!;
				if (crossSpan.minY <= span.maxY + 6 && crossSpan.maxY >= span.minY - 6) {
					const cSpine = crossGroups[c]!.spineX;
					if (maxOverlappingCrossSpineX === null || cSpine > maxOverlappingCrossSpineX) {
						maxOverlappingCrossSpineX = cSpine;
					}
				}
			}

			let maxIntraClusterLane = lane;
			for (let j = 0; j < intraSpans.length; j += 1) {
				const other = intraSpans[j]!;
				if (other.minY <= span.maxY + 6 && other.maxY >= span.minY - 6) {
					const otherLane = intraLanes[j] ?? 0;
					if (otherLane > maxIntraClusterLane) maxIntraClusterLane = otherLane;
				}
			}

			const intraCeiling = Math.max(1.5, effectiveMinCardX - 2.0);
			const defaultFloor = Math.min(3.5, intraCeiling);
			const crossProtectedFloor =
				maxOverlappingCrossSpineX !== null ? maxOverlappingCrossSpineX + CROSS_INTRA_BAND_GAP : null;
			const floor =
				crossProtectedFloor !== null && crossProtectedFloor <= intraCeiling ? crossProtectedFloor : defaultFloor;
			const baseSpineX = Math.min(intraCeiling, Math.max(floor, effectiveMinCardX - SPINE_CARD_GAP));

			let rawSpineX: number;
			if (baseSpineX - maxIntraClusterLane * INTRA_LANE_STEP >= floor) {
				rawSpineX = baseSpineX - lane * INTRA_LANE_STEP;
			} else if (maxIntraClusterLane > 0) {
				const compressedStep = (baseSpineX - floor) / maxIntraClusterLane;
				rawSpineX = baseSpineX - lane * compressedStep;
			} else {
				rawSpineX = baseSpineX;
			}

			let spineX = Math.round(Math.max(floor, Math.min(intraCeiling, rawSpineX)) * 10) / 10;
			// Guard against rare multi-depth convergence where two overlapping intra callers with
			// different card indents step onto the same column.
			for (let attempt = 0; attempt < 4; attempt += 1) {
				const collides = placedIntra.some(
					other =>
						other.minY <= span.maxY + 6 && other.maxY >= span.minY - 6 && Math.abs(other.spineX - spineX) < 2.0,
				);
				if (!collides || spineX - INTRA_LANE_STEP < floor) break;
				spineX = Math.round(Math.max(floor, spineX - INTRA_LANE_STEP) * 10) / 10;
			}
			placedIntra.push({ minY: span.minY, maxY: span.maxY, spineX });

			const branches: MeasuredBranch[] = sorted.map((item, idx) => ({
				id: item.id,
				x1: item.x1,
				y1: item.y1,
				x2: item.x2,
				y2: item.y2,
				spineX,
				branchIndex: idx,
				branchCount: sorted.length,
				crossMachine: false,
				state: item.state,
				label: item.label,
			}));
			nextGroups.push({
				key: `intra:${sourceKey}`,
				crossMachine: false,
				laneIndex: lane,
				spineX,
				x1: sorted[0]!.x1,
				y1: sorted[0]!.y1,
				allFading: sorted.every(item => item.state === "fading"),
				branches,
			});
		}

		setGroups(prev => (busGroupsEqual(prev, nextGroups) ? prev : nextGroups));
	};

	const measureRef = useRef(measure);
	measureRef.current = measure;

	// Re-measure synchronously when the stabilized links reference or tree layout version actually changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: links & layoutVersion intentionally drive synchronous re-measurement
	useLayoutEffect(() => {
		measuredDuringLayoutRef.current = false;
		measureRef.current();
	}, [links, layoutVersion]);

	// Mount-only observers reading linksRef so ResizeObserver / MutationObserver are never torn down & rebuilt on event ticks.
	// biome-ignore lint/correctness/useExhaustiveDependencies: mount-only observer setup reads live containerRef/linksRef/measureRef
	useEffect(() => {
		if (!measuredDuringLayoutRef.current) {
			measureRef.current();
		}
		const container = containerRef.current;
		if (!container) return;

		let rafId: number | null = null;
		const scheduleMeasure = () => {
			if (linksRef.current.length === 0) return;
			if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
				measureRef.current();
				return;
			}
			if (rafId !== null) return;
			rafId = window.requestAnimationFrame(() => {
				rafId = null;
				measureRef.current();
			});
		};

		let resizeObserver: ResizeObserver | null = null;
		const observedHostNodes = new WeakSet<Element>();
		const syncObservedHostNodes = () => {
			if (!resizeObserver) return;
			for (const hostEl of container.querySelectorAll<HTMLElement>("[data-host-node]")) {
				if (!observedHostNodes.has(hostEl)) {
					observedHostNodes.add(hostEl);
					resizeObserver.observe(hostEl);
				}
			}
		};
		if (typeof ResizeObserver !== "undefined") {
			resizeObserver = new ResizeObserver(scheduleMeasure);
			resizeObserver.observe(container);
			syncObservedHostNodes();
		}

		let mutationObserver: MutationObserver | null = null;
		if (typeof MutationObserver !== "undefined") {
			mutationObserver = new MutationObserver(records => {
				for (const record of records) {
					const target = record.target as Node | null;
					if (target && target instanceof Element && target.closest("[data-bot-call-pulse-overlay]")) {
						continue;
					}
					syncObservedHostNodes();
					scheduleMeasure();
					return;
				}
			});
			mutationObserver.observe(container, { childList: true, subtree: true });
		}

		let cancelled = false;
		if (typeof document !== "undefined" && document.fonts?.ready) {
			void document.fonts.ready.then(() => {
				if (!cancelled) scheduleMeasure();
			});
		}

		return () => {
			cancelled = true;
			if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
				window.cancelAnimationFrame(rafId);
			}
			resizeObserver?.disconnect();
			mutationObserver?.disconnect();
		};
	}, []);

	if (groups.length === 0) return null;

	return (
		<svg
			aria-hidden="true"
			data-bot-call-pulse-overlay=""
			className="pointer-events-none absolute inset-0 z-10 h-full w-full overflow-visible"
		>
			{groups.map(group => {
				const strokeColor = group.crossMachine ? "var(--omp-accent)" : "var(--omp-success)";
				const baseTreeD = buildSharedTreeBasePath(group);
				const stepMs = group.branches.length > 1 ? Math.round(1650 / group.branches.length) : 0;
				// Deduplicate target dots + ripple rings when multiple branches resolve to the same
				// target coordinate (e.g. parallel calls landing on a collapsed host header), preferring
				// an active branch over a fading one.
				const targetDotWinnerByCoord = new Map<string, { id: string; active: boolean }>();
				for (const branch of group.branches) {
					const coordKey = `${branch.x2.toFixed(1)}:${branch.y2.toFixed(1)}`;
					const branchActive = branch.state === "active";
					const existing = targetDotWinnerByCoord.get(coordKey);
					if (!existing || (!existing.active && branchActive)) {
						targetDotWinnerByCoord.set(coordKey, { id: branch.id, active: branchActive });
					}
				}
				const winningTargetDotBranchIds = new Set<string>();
				for (const winner of targetDotWinnerByCoord.values()) {
					winningTargetDotBranchIds.add(winner.id);
				}

				return (
					<g
						key={group.key}
						data-bus-group={group.key}
						data-bus-spine-x={group.spineX.toFixed(1)}
						style={{
							opacity: group.allFading ? 0.34 : 1,
							transition: "opacity 600ms ease-out",
						}}
					>
						{/* Single deduplicated quiet base tree (zero overlapping alpha stacking) */}
						{baseTreeD && (
							<path
								d={baseTreeD}
								data-bus-trunk=""
								fill="none"
								stroke={strokeColor}
								strokeWidth={group.crossMachine ? 1.4 : 1.25}
								strokeOpacity={group.crossMachine ? 0.28 : 0.24}
								strokeLinecap="round"
								strokeLinejoin="round"
							/>
						)}

						{/* Single caller anchor dot at the source card's left edge */}
						<circle
							cx={group.x1}
							cy={group.y1}
							r={2}
							fill={strokeColor}
							fillOpacity={0.85}
							stroke="var(--omp-sidebar-bg, var(--omp-bg-primary))"
							strokeWidth={0.9}
						/>

						{/* Per-target traveling pulse & target card-edge anchor dot */}
						{group.branches.map(branch => {
							const d = buildElbowPath(branch.x1, branch.y1, branch.x2, branch.y2, branch.spineX);
							const isFading = branch.state === "fading";
							const delayMs = branch.branchIndex * stepMs + group.laneIndex * 280;
							const staggerDelay = delayMs > 0 ? `${-delayMs}ms` : undefined;
							const showTargetDot = winningTargetDotBranchIds.has(branch.id);
							return (
								<g
									key={branch.id}
									data-call-link-id={branch.id}
									data-cross-machine={branch.crossMachine ? "true" : "false"}
									data-spine-x={branch.spineX.toFixed(1)}
									style={{
										opacity: isFading && !group.allFading ? 0.35 : 1,
										transition: "opacity 600ms ease-out",
									}}
								>
									{/* Subtle traveling glow */}
									<path
										d={d}
										pathLength={100}
										fill="none"
										stroke={strokeColor}
										strokeWidth={branch.crossMachine ? 3.2 : 2.8}
										strokeOpacity={isFading ? 0.06 : 0.12}
										strokeLinecap="round"
										strokeLinejoin="round"
										style={staggerDelay ? { animationDelay: staggerDelay } : undefined}
										className="omp-bot-call-pulse-path"
									/>
									{/* Crisp traveling luminous pulse gliding from caller down shared spine into target */}
									<path
										d={d}
										pathLength={100}
										fill="none"
										stroke={strokeColor}
										strokeWidth={branch.crossMachine ? 1.75 : 1.45}
										strokeOpacity={isFading ? 0.42 : 0.9}
										strokeLinecap="round"
										strokeLinejoin="round"
										style={staggerDelay ? { animationDelay: staggerDelay } : undefined}
										className="omp-bot-call-pulse-path"
									/>
									{/* Target anchor dot placed cleanly at the card's left edge (off the vertical spine) */}
									{showTargetDot && (
										<>
											<circle
												cx={branch.x2}
												cy={branch.y2}
												r={2.1}
												fill={strokeColor}
												fillOpacity={0.95}
												stroke="var(--omp-sidebar-bg, var(--omp-bg-primary))"
												strokeWidth={0.9}
											/>
											{!isFading && (
												<circle
													cx={branch.x2}
													cy={branch.y2}
													r={2.1}
													fill="none"
													stroke={strokeColor}
													strokeWidth={0.9}
													className="omp-bot-call-node-ring"
												/>
											)}
										</>
									)}
								</g>
							);
						})}
					</g>
				);
			})}
		</svg>
	);
}
