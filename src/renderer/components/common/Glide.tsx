/**
 * A selection mark that travels: one element that sits under the selected item
 * of its parent and slides to the next one when the selection changes, instead
 * of one highlight fading out while another fades in.
 *
 * Render it as a child of the positioned container that holds the items. It
 * finds the selected item with `selector`, measures it, and exposes the box as
 * custom properties the `.omp-glide` rules turn into a transform. The container
 * gets `data-glide-ready` once a box is known, which is the cue for the items'
 * own selected styling to step aside; until then (first paint, a selected item
 * that is not rendered, an environment without layout) the items look exactly
 * as they do without this component.
 */

import { useEffect, useLayoutEffect, useRef } from "react";

export type GlideVariant = "pill" | "thumb" | "underline";

export interface GlideProps {
	/** Identity of the selection. The mark slides only when this changes. */
	activeKey: string | null;
	/** Matches the selected item inside the container. */
	selector: string;
	variant: GlideVariant;
}

export function Glide({ activeKey, selector, variant }: GlideProps) {
	const markRef = useRef<HTMLSpanElement>(null);
	const lastKey = useRef<string | null>(null);
	const lastBox = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
	const placeRef = useRef<(slide: boolean) => void>(() => {});

	placeRef.current = (slide: boolean) => {
		const mark = markRef.current;
		const container = mark?.parentElement;
		if (!mark || !container) return;
		const target = activeKey === null ? null : container.querySelector<HTMLElement>(selector);
		const box = target?.getBoundingClientRect();
		if (!target || !box || box.width === 0 || box.height === 0) {
			lastBox.current = null;
			container.removeAttribute("data-glide-ready");
			mark.hidden = true;
			return;
		}
		const origin = container.getBoundingClientRect();
		// Divide out ancestor CSS transforms (e.g. `.omp-pop-in` scale(.92) or
		// `.omp-scale-in` scale(.94) on first paint): `getBoundingClientRect()`
		// returns scaled viewport pixels while `--glide-x/y/w/h`, `clientLeft/Top`,
		// and `scrollLeft/Top` are unscaled local layout coordinates. Because
		// Blink computes `offsetWidth/Height` from independently pixel-snapped
		// edges (up to `< 1px` drift from `origin.width/height` on unscaled
		// subpixel containers), snap differences within `1.05px` to `1`.
		const rawScaleX =
			container.offsetWidth > 0 && origin.width > 0 && Math.abs(origin.width - container.offsetWidth) > 1.05
				? origin.width / container.offsetWidth
				: 1;
		const rawScaleY =
			container.offsetHeight > 0 && origin.height > 0 && Math.abs(origin.height - container.offsetHeight) > 1.05
				? origin.height / container.offsetHeight
				: 1;
		const scaleX = Number.isFinite(rawScaleX) && rawScaleX > 0.01 ? rawScaleX : 1;
		const scaleY = Number.isFinite(rawScaleY) && rawScaleY > 0.01 ? rawScaleY : 1;
		const x = (box.left - origin.left) / scaleX - container.clientLeft + container.scrollLeft;
		const y = (box.top - origin.top) / scaleY - container.clientTop + container.scrollTop;
		const w = box.width / scaleX;
		const h = box.height / scaleY;
		const wasHidden = mark.hidden || !container.hasAttribute("data-glide-ready");
		const prev = lastBox.current;
		// Skip style mutations and synchronous reflow when geometry is unchanged.
		if (!wasHidden && prev && prev.x === x && prev.y === y && prev.w === w && prev.h === h) {
			return;
		}
		lastBox.current = { x, y, w, h };
		// A mark that was not on screen has nowhere to slide from: it appears in place.
		const animate = slide && !wasHidden;
		if (!animate) mark.style.transitionDuration = "0s";
		mark.hidden = false;
		mark.style.setProperty("--glide-x", `${x}px`);
		mark.style.setProperty("--glide-y", `${y}px`);
		mark.style.setProperty("--glide-w", `${w}px`);
		mark.style.setProperty("--glide-h", `${h}px`);
		if (!animate) {
			// Commit the jump before transitions come back on.
			mark.getBoundingClientRect();
			mark.style.transitionDuration = "";
		}
		container.setAttribute("data-glide-ready", "");
	};

	// Every render: an item can move without the selection changing (a list
	// reorders, a group collapses), and then the mark follows without sliding.
	useLayoutEffect(() => {
		const moved = lastKey.current !== null && lastKey.current !== activeKey;
		lastKey.current = activeKey;
		placeRef.current(moved);
	});

	// The container resizing (window, panel, font size) moves every item at once,
	// and an ancestor `.omp-pop-in`/`.omp-scale-in` entrance transform settles on animationend.
	useEffect(() => {
		const container = markRef.current?.parentElement;
		if (!container) return;
		let observer: ResizeObserver | undefined;
		if (typeof ResizeObserver !== "undefined") {
			let first = true;
			observer = new ResizeObserver(() => {
				// The observer reports once on observe(); that would cancel a slide in flight.
				if (first) first = false;
				else placeRef.current(false);
			});
			observer.observe(container);
		}
		const animatedAncestor =
			typeof container.closest === "function" ? container.closest(".omp-pop-in, .omp-scale-in") : null;
		const onAnimationEnd = (event: Event) => {
			if (event.target === animatedAncestor) placeRef.current(false);
		};
		animatedAncestor?.addEventListener("animationend", onAnimationEnd);
		return () => {
			animatedAncestor?.removeEventListener("animationend", onAnimationEnd);
			observer?.disconnect();
			container.removeAttribute("data-glide-ready");
		};
	}, []);

	return <span aria-hidden className={`omp-glide omp-glide--${variant}`} hidden ref={markRef} />;
}
