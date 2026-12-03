/**
 * Orbital Core brand mark (matches resources/icon-source.svg): a central core
 * encircled by two open orbital arcs and two diagonally balanced satellite dots.
 * Single source of truth for the in-app logo geometry; colored via `color`
 * (defaults to currentColor) and sized via `size`. `tile` wraps it in a rounded
 * badge tile for sidebars and headers.
 */
import { cx } from "../../lib/format";

/** Open orbital arc paths on a 32-unit grid (r=11 centered at 16,16). */
const ORBIT_ARCS = ["M 5.73 19.94 A 11 11 0 0 1 19.94 5.73", "M 26.27 12.06 A 11 11 0 0 1 12.06 26.27"] as const;

function Glyph({ size, stroke }: { size: number; stroke: string }) {
	return (
		<svg
			width={size}
			height={size}
			viewBox="0 0 32 32"
			fill="none"
			xmlns="http://www.w3.org/2000/svg"
			aria-hidden="true"
			className="shrink-0"
		>
			<circle cx="16" cy="16" r="5.5" fill={stroke} />
			{ORBIT_ARCS.map(d => (
				<path key={d} d={d} stroke={stroke} strokeWidth="2.4" strokeLinecap="round" />
			))}
			<circle cx="23.78" cy="8.22" r="1.85" fill={stroke} />
			<circle cx="8.22" cy="23.78" r="1.85" fill={stroke} />
		</svg>
	);
}

export interface PiLogoProps {
	/** Glyph size in px (the SVG viewport is square). */
	size?: number;
	/** Glyph color (any CSS color); defaults to currentColor. */
	color?: string;
	/** Wrap the glyph in the rounded tile (badge form). */
	tile?: boolean;
	className?: string;
}

export function PiLogo({ size = 16, color, tile, className }: PiLogoProps) {
	if (!tile) {
		return (
			<span className={cx("inline-flex", className)}>
				<Glyph size={size} stroke={color ?? "currentColor"} />
			</span>
		);
	}

	return (
		<span
			className={cx("inline-flex items-center justify-center rounded-md bg-[var(--omp-btn-primary-bg)]", className)}
			style={{ width: size, height: size }}
		>
			<Glyph size={size * 0.7} stroke="var(--omp-btn-primary-text)" />
		</span>
	);
}
