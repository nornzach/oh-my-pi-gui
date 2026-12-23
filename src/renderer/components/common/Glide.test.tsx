import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Glide } from "./Glide";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

let root: Root | null = null;

function setLayoutMetrics(
	el: Element,
	metrics: { offsetWidth: number; offsetHeight: number; rect: () => DOMRect },
): void {
	Object.defineProperty(el, "offsetWidth", { configurable: true, get: () => metrics.offsetWidth });
	Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => metrics.offsetHeight });
	Object.defineProperty(el, "clientLeft", { configurable: true, get: () => 0 });
	Object.defineProperty(el, "clientTop", { configurable: true, get: () => 0 });
	Object.defineProperty(el, "scrollLeft", { configurable: true, get: () => 0 });
	Object.defineProperty(el, "scrollTop", { configurable: true, get: () => 0 });
	(el as HTMLElement).getBoundingClientRect = metrics.rect;
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
	return {
		x: left,
		y: top,
		left,
		top,
		width,
		height,
		right: left + width,
		bottom: top + height,
		toJSON: () => ({}),
	} as DOMRect;
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	document.body.innerHTML = "";
});

describe("Glide (#128)", () => {
	it("divides out ancestor .omp-pop-in scale transform on first paint and re-measures on animationend", async () => {
		let scale = 0.92;
		let targetLocalX = 108.66;
		let targetWidth = 104.67;
		const popover = document.createElement("div");
		popover.className = "omp-pop-in";
		const segmented = document.createElement("div");
		segmented.className = "omp-segmented";
		popover.appendChild(segmented);
		document.body.appendChild(popover);

		// Unscaled layout: container 320x32 at left=100; selected button at local x=108.66, w=104.67, h=28.
		setLayoutMetrics(segmented as unknown as Element, {
			offsetWidth: 320,
			offsetHeight: 32,
			rect: () => makeRect(100, 50, 320 * scale, 32 * scale),
		});

		root = createRoot(segmented as unknown as Element);
		await act(async () => {
			root?.render(
				<>
					<button
						ref={node => {
							if (!node) return;
							setLayoutMetrics(node, {
								offsetWidth: 105,
								offsetHeight: 28,
								rect: () => makeRect(100 + 2 * scale, 50 + 2 * scale, 104.67 * scale, 28 * scale),
							});
						}}
						type="button"
					>
						Light
					</button>
					<button
						aria-pressed="true"
						ref={node => {
							if (!node) return;
							setLayoutMetrics(node, {
								offsetWidth: 105,
								offsetHeight: 28,
								rect: () =>
									makeRect(100 + targetLocalX * scale, 50 + 2 * scale, targetWidth * scale, 28 * scale),
							});
						}}
						type="button"
					>
						Dark
					</button>
					<Glide activeKey="dark" selector='[aria-pressed="true"]' variant="thumb" />
				</>,
			);
		});

		const mark = segmented.querySelector<HTMLSpanElement>(".omp-glide");
		expect(mark).not.toBeNull();
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-x"))).toBeCloseTo(108.66, 2);
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-w"))).toBeCloseTo(104.67, 2);
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-y"))).toBeCloseTo(2, 2);
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-h"))).toBeCloseTo(28, 2);

		// When the entrance animation finishes and final geometry settles, animationend re-measures.
		scale = 1;
		targetLocalX = 110;
		targetWidth = 106;
		await act(async () => {
			popover.dispatchEvent(new window.Event("animationend", { bubbles: true }));
		});
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-x"))).toBeCloseTo(110, 2);
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-w"))).toBeCloseTo(106, 2);
	});

	it("handles ancestor .omp-scale-in modal entrance transform and animationend re-measure", async () => {
		let scale = 0.94;
		let targetLocalX = 120;
		const modal = document.createElement("div");
		modal.className = "omp-scale-in";
		const segmented = document.createElement("div");
		modal.appendChild(segmented);
		document.body.appendChild(modal);

		setLayoutMetrics(segmented as unknown as Element, {
			offsetWidth: 240,
			offsetHeight: 30,
			rect: () => makeRect(80, 40, 240 * scale, 30 * scale),
		});

		root = createRoot(segmented as unknown as Element);
		await act(async () => {
			root?.render(
				<>
					<button
						aria-pressed="true"
						ref={node => {
							if (!node) return;
							setLayoutMetrics(node, {
								offsetWidth: 116,
								offsetHeight: 26,
								rect: () => makeRect(80 + targetLocalX * scale, 40 + 2 * scale, 116 * scale, 26 * scale),
							});
						}}
						type="button"
					>
						Option B
					</button>
					<Glide activeKey="b" selector='[aria-pressed="true"]' variant="thumb" />
				</>,
			);
		});

		const mark = segmented.querySelector<HTMLSpanElement>(".omp-glide");
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-x"))).toBeCloseTo(120, 2);
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-w"))).toBeCloseTo(116, 2);

		scale = 1;
		targetLocalX = 122;
		await act(async () => {
			modal.dispatchEvent(new window.Event("animationend", { bubbles: true }));
		});
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-x"))).toBeCloseTo(122, 2);
	});

	it("snaps subpixel offsetWidth/offsetHeight rounding differences to scale 1 on unscaled containers", async () => {
		const bar = document.createElement("div");
		document.body.appendChild(bar);

		// Unscaled container with Blink independently pixel-snapped edges: e.g.
		// top=100.45, height=28.10 -> offsetHeight=round(128.55)-round(100.45)=29
		// (0.90px drift). Must snap to scale 1 instead of distorting --glide-w/--glide-h.
		setLayoutMetrics(bar as unknown as Element, {
			offsetWidth: 201,
			offsetHeight: 29,
			rect: () => makeRect(10.45, 100.45, 200.1, 28.1),
		});

		root = createRoot(bar as unknown as Element);
		await act(async () => {
			root?.render(
				<>
					<button
						aria-selected="true"
						ref={node => {
							if (!node) return;
							setLayoutMetrics(node, {
								offsetWidth: 80,
								offsetHeight: 28,
								rect: () => makeRect(10.45 + 40, 100.45, 79.8, 28.1),
							});
						}}
						type="button"
					>
						Tab
					</button>
					<Glide activeKey="tab" selector='[aria-selected="true"]' variant="underline" />
				</>,
			);
		});

		const mark = bar.querySelector<HTMLSpanElement>(".omp-glide");
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-x"))).toBeCloseTo(40, 4);
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-w"))).toBeCloseTo(79.8, 4);
		expect(Number.parseFloat(mark!.style.getPropertyValue("--glide-h"))).toBeCloseTo(28.1, 4);
	});
});
