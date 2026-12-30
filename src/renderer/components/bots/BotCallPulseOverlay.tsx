import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { BotCrossCallLink } from "../../../shared/bot-protocol";

export interface BotCallPulseOverlayProps {
	containerRef: RefObject<HTMLDivElement | null>;
	links: readonly BotCrossCallLink[];
	/** Changes whenever expanded hosts, sort order, or visible rows change so anchor coordinates re-measure. */
	layoutVersion: string;
}

interface MeasuredArc {
	id: string;
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	cx: number;
	cy: number;
	laneIndex: number;
	crossMachine: boolean;
	state: "active" | "fading";
	label: string | null;
}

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

const MAX_INTRA_HOST_ARCS_PER_SOURCE = 6;

function measureLinkArc(container: HTMLElement, link: BotCrossCallLink, laneIndex: number): MeasuredArc | null {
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

	const containerRect = container.getBoundingClientRect();
	const fromRect = fromEl.getBoundingClientRect();
	const toRect = toEl.getBoundingClientRect();
	if (fromRect.height === 0 || toRect.height === 0) return null;

	const y1 = fromRect.top - containerRect.top + fromRect.height / 2;
	const y2 = toRect.top - containerRect.top + toRect.height / 2;
	if (!Number.isFinite(y1) || !Number.isFinite(y2) || Math.abs(y2 - y1) < 4) return null;

	// Hug the quiet left rail of the sidebar so arcs never cross text or avatars; fan concurrent arcs across up to 6 clean non-overlapping lanes.
	const xAnchor = link.crossMachine ? 7 : 10.5;
	const span = Math.abs(y2 - y1);
	const baseBow = link.crossMachine
		? Math.min(2.2, Math.max(1.3, span * 0.045))
		: Math.min(2.2, Math.max(1.2, span * 0.04));
	const laneOffset = link.crossMachine ? (laneIndex % 4) * 1.35 : (laneIndex % MAX_INTRA_HOST_ARCS_PER_SOURCE) * 1.35;
	const cx = Math.max(0.2, xAnchor - baseBow - laneOffset);
	const cy = (y1 + y2) / 2;

	return {
		id: link.id,
		x1: xAnchor,
		y1,
		x2: xAnchor,
		y2,
		cx,
		cy,
		laneIndex,
		crossMachine: link.crossMachine,
		state: link.state,
		label: link.label ?? null,
	};
}

function arcsEqual(a: readonly MeasuredArc[], b: readonly MeasuredArc[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		const x = a[i];
		const y = b[i];
		if (
			!x ||
			!y ||
			x.id !== y.id ||
			x.x1 !== y.x1 ||
			x.y1 !== y.y1 ||
			x.x2 !== y.x2 ||
			x.y2 !== y.y2 ||
			x.cx !== y.cx ||
			x.cy !== y.cy ||
			x.laneIndex !== y.laneIndex ||
			x.crossMachine !== y.crossMachine ||
			x.state !== y.state
		) {
			return false;
		}
	}
	return true;
}

/**
 * Renders delicate, luminous SVG Bézier pulse arcs connecting calling bots (or groups) to target bots
 * across machines (or within the same machine) along the left gutter of the roster tree.
 */
export function BotCallPulseOverlay({ containerRef, links, layoutVersion }: BotCallPulseOverlayProps) {
	const [arcs, setArcs] = useState<MeasuredArc[]>([]);
	const linksRef = useRef(links);
	linksRef.current = links;
	const measuredDuringLayoutRef = useRef(false);

	const measure = () => {
		const currentLinks = linksRef.current;
		const container = containerRef.current;
		if (!container || currentLinks.length === 0) {
			measuredDuringLayoutRef.current = Boolean(container);
			setArcs(prev => (prev.length === 0 ? prev : []));
			return;
		}
		measuredDuringLayoutRef.current = true;
		const next: MeasuredArc[] = [];
		let crossLane = 0;
		const intraLaneBySource = new Map<string, number>();
		// Prioritize active links over fading ones when capping intra-host lanes per source.
		const orderedLinks =
			currentLinks.length > 1
				? [...currentLinks].sort((a, b) => (a.state === b.state ? 0 : a.state === "active" ? -1 : 1))
				: currentLinks;
		for (const link of orderedLinks) {
			if (link.crossMachine) {
				const arc = measureLinkArc(container, link, crossLane);
				if (arc) {
					crossLane += 1;
					next.push(arc);
				}
				continue;
			}
			const sourceKey = `${link.fromHostKey}:${link.fromBotId ?? link.groupId ?? link.fromBotName ?? "chief"}`;
			const usedLanes = intraLaneBySource.get(sourceKey) ?? 0;
			if (usedLanes >= MAX_INTRA_HOST_ARCS_PER_SOURCE) continue;
			const arc = measureLinkArc(container, link, usedLanes);
			if (arc) {
				intraLaneBySource.set(sourceKey, usedLanes + 1);
				next.push(arc);
			}
		}
		setArcs(prev => (arcsEqual(prev, next) ? prev : next));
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

	if (arcs.length === 0) return null;

	return (
		<svg
			aria-hidden="true"
			data-bot-call-pulse-overlay=""
			className="pointer-events-none absolute inset-0 z-10 h-full w-full overflow-visible"
		>
			{arcs.map(arc => {
				const d = `M ${arc.x1.toFixed(1)} ${arc.y1.toFixed(1)} Q ${arc.cx.toFixed(1)} ${arc.cy.toFixed(1)} ${arc.x2.toFixed(1)} ${arc.y2.toFixed(1)}`;
				const isFading = arc.state === "fading";
				const strokeColor = arc.crossMachine ? "var(--omp-accent)" : "var(--omp-success)";
				const staggerDelay = arc.laneIndex > 0 ? `${-(arc.laneIndex % 5) * 280}ms` : undefined;
				return (
					<g
						key={arc.id}
						data-call-link-id={arc.id}
						data-cross-machine={arc.crossMachine ? "true" : "false"}
						style={{
							opacity: isFading ? 0.32 : 1,
							transition: "opacity 600ms ease-out",
						}}
					>
						{/* Delicate translucent base tether */}
						<path
							d={d}
							fill="none"
							stroke={strokeColor}
							strokeWidth={arc.crossMachine ? 1.5 : 1.25}
							strokeOpacity={arc.crossMachine ? 0.24 : 0.2}
							strokeLinecap="round"
						/>
						{/* Soft matching-color halo glow (avoids costly SVG filter repaints) */}
						<path
							d={d}
							pathLength={100}
							fill="none"
							stroke={strokeColor}
							strokeWidth={arc.crossMachine ? 4.5 : 3.5}
							strokeOpacity={isFading ? 0.08 : 0.16}
							strokeLinecap="round"
							style={staggerDelay ? { animationDelay: staggerDelay } : undefined}
							className="omp-bot-call-pulse-path"
						/>
						{/* Crisp traveling luminous energy wave */}
						<path
							d={d}
							pathLength={100}
							fill="none"
							stroke={strokeColor}
							strokeWidth={arc.crossMachine ? 1.9 : 1.5}
							strokeOpacity={isFading ? 0.45 : 0.92}
							strokeLinecap="round"
							style={staggerDelay ? { animationDelay: staggerDelay } : undefined}
							className="omp-bot-call-pulse-path"
						/>
						{/* Caller & callee subtle anchor nodes */}
						<circle cx={arc.x1} cy={arc.y1} r={2} fill={strokeColor} fillOpacity={0.85} />
						<circle cx={arc.x2} cy={arc.y2} r={2.2} fill={strokeColor} fillOpacity={0.95} />
						{!isFading && (
							<circle
								cx={arc.x2}
								cy={arc.y2}
								r={2.2}
								fill="none"
								stroke={strokeColor}
								strokeWidth={1}
								className="omp-bot-call-node-ring"
							/>
						)}
					</g>
				);
			})}
		</svg>
	);
}
