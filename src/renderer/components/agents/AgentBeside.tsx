/**
 * A page beside its session's conversation (plan/24 §3.3): two panes of one
 * tab, with the split view's divider, minimum share and keyboard steps.
 */

import { Columns2 } from "lucide-react";
import {
	type CSSProperties,
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	useEffect,
	useRef,
	useState,
} from "react";
import { cx } from "../../lib/format";
import { useT } from "../../lib/i18n";

const DIVIDER_SIZE = 5;
const RATIO_STEP = 0.05;

function clampRatio(ratio: number): number {
	return Math.min(0.8, Math.max(0.2, ratio));
}

export function AgentBeside({ conversation, page }: { conversation: ReactNode; page: ReactNode }) {
	const t = useT();
	const rootRef = useRef<HTMLDivElement>(null);
	const dragging = useRef(false);
	const dragBoundsRef = useRef<{ left: number; width: number } | null>(null);
	const pendingRatioRef = useRef<number | null>(null);
	const rafIdRef = useRef<number | null>(null);
	const [ratio, setRatio] = useState(0.5);
	const ratioRef = useRef(ratio);
	ratioRef.current = ratio;

	useEffect(() => {
		return () => {
			if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
				cancelAnimationFrame(rafIdRef.current);
				rafIdRef.current = null;
			}
		};
	}, []);

	const applyCssRatio = (next: number) => {
		const el = rootRef.current;
		if (!el) return;
		el.style.setProperty("--omp-beside-left", `${next}fr`);
		el.style.setProperty("--omp-beside-right", `${1 - next}fr`);
	};

	const computeRatio = (clientX: number): number => {
		const bounds = dragBoundsRef.current;
		return bounds && bounds.width > 0 ? clampRatio((clientX - bounds.left) / bounds.width) : ratioRef.current;
	};

	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
		event.preventDefault();
		setRatio(value => clampRatio(value + (event.key === "ArrowRight" ? RATIO_STEP : -RATIO_STEP)));
	};

	const finish = (event: PointerEvent<HTMLDivElement>) => {
		if (!dragging.current) return;
		dragging.current = false;
		dragBoundsRef.current = null;
		if (rafIdRef.current !== null && typeof cancelAnimationFrame === "function") {
			cancelAnimationFrame(rafIdRef.current);
			rafIdRef.current = null;
		}
		if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
			event.currentTarget.releasePointerCapture(event.pointerId);
		}
		if (pendingRatioRef.current !== null) {
			const committed = pendingRatioRef.current;
			pendingRatioRef.current = null;
			applyCssRatio(committed);
			setRatio(committed);
		}
	};

	return (
		<div
			className="omp-agent-beside grid min-h-0 flex-1"
			ref={rootRef}
			style={
				{
					"--omp-beside-left": `${ratio}fr`,
					"--omp-beside-right": `${1 - ratio}fr`,
					gridTemplateColumns: `var(--omp-beside-left, ${ratio}fr) ${DIVIDER_SIZE}px var(--omp-beside-right, ${1 - ratio}fr)`,
					gridTemplateRows: "minmax(0, 1fr)",
				} as CSSProperties
			}
		>
			<div className="relative flex min-h-0 min-w-0 flex-col overflow-hidden">{conversation}</div>
			<div
				aria-label={t("split.resize")}
				aria-orientation="vertical"
				aria-valuemax={80}
				aria-valuemin={20}
				aria-valuenow={Math.round(ratio * 100)}
				className={cx(
					"omp-split-divider group relative z-20 cursor-col-resize touch-none bg-[var(--omp-border-muted)] focus-visible:bg-[var(--omp-accent)]",
				)}
				onKeyDown={onKeyDown}
				onLostPointerCapture={finish}
				onPointerCancel={finish}
				onPointerDown={event => {
					dragging.current = true;
					const bounds = rootRef.current?.getBoundingClientRect();
					dragBoundsRef.current = bounds ? { left: bounds.left, width: bounds.width } : null;
					pendingRatioRef.current = null;
					event.currentTarget.setPointerCapture(event.pointerId);
				}}
				onPointerMove={event => {
					if (!dragging.current) return;
					const next = computeRatio(event.clientX);
					pendingRatioRef.current = next;
					if (typeof requestAnimationFrame === "function") {
						if (rafIdRef.current === null) {
							rafIdRef.current = requestAnimationFrame(() => {
								rafIdRef.current = null;
								if (pendingRatioRef.current !== null) applyCssRatio(pendingRatioRef.current);
							});
						}
					} else {
						applyCssRatio(next);
					}
				}}
				onPointerUp={finish}
				role="separator"
				tabIndex={0}
			>
				<span className="pointer-events-none absolute inset-0 m-auto flex h-5 w-5 items-center justify-center rounded-full bg-[var(--omp-bg-elevated)] text-[var(--omp-dim)] opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
					<Columns2 size={12} />
				</span>
			</div>
			<div className="relative flex min-h-0 min-w-0 flex-col overflow-hidden">{page}</div>
		</div>
	);
}
