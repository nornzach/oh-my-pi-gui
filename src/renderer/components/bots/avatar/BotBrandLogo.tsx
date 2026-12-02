import { cx } from "../../../lib/format";

export interface BotBrandLogoProps {
	size?: number;
	className?: string;
	tile?: boolean;
	strokeWidth?: number;
}

export function BotBrandLogo({ size = 18, className, tile = false }: BotBrandLogoProps) {
	const glyph = (iconSize: number) => (
		<svg
			aria-hidden="true"
			className="shrink-0"
			fill="none"
			height={iconSize}
			viewBox="0 0 32 32"
			width={iconSize}
			xmlns="http://www.w3.org/2000/svg"
		>
			<rect height="18" rx="6.5" stroke="currentColor" strokeWidth="2.4" width="22" x="5" y="8" />
			<path d="M16 4.5V8" stroke="currentColor" strokeLinecap="round" strokeWidth="2.4" />
			<circle cx="16" cy="3.8" fill="currentColor" r="1.6" />
			<rect fill="currentColor" height="5.5" rx="1.3" width="2.6" x="10.8" y="14.2" />
			<rect fill="currentColor" height="5.5" rx="1.3" width="2.6" x="18.6" y="14.2" />
		</svg>
	);

	if (!tile) {
		return <span className={cx("inline-flex items-center justify-center", className)}>{glyph(size)}</span>;
	}

	return (
		<span
			className={cx(
				"inline-flex items-center justify-center rounded-xl bg-(--omp-accent-dim) text-(--omp-accent)",
				className,
			)}
			style={{ width: size, height: size }}
		>
			{glyph(Math.round(size * 0.64))}
		</span>
	);
}
