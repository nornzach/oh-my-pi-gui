import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { computeSmoothStreamStep, useThrottledText } from "./use-throttled-text";

describe("computeSmoothStreamStep", () => {
	it("releases small deltas immediately without drag", () => {
		expect(computeSmoothStreamStep(1)).toBe(1);
		expect(computeSmoothStreamStep(3)).toBe(3);
	});

	it("smoothly paces medium bursts across multiple frames", () => {
		expect(computeSmoothStreamStep(10)).toBe(4);
		expect(computeSmoothStreamStep(40)).toBe(12);
	});

	it("accelerates smoothly on large bursts so long outputs never lag behind", () => {
		const large = computeSmoothStreamStep(400);
		expect(large).toBeGreaterThan(150);
		expect(large).toBeLessThan(400);
	});
});

function ThrottledTextProbe({
	text,
	intervalMs,
	enabled,
	observed,
}: {
	text: string;
	intervalMs: number;
	enabled: boolean;
	observed: string[];
}) {
	const value = useThrottledText(text, intervalMs, enabled);
	observed.push(value);
	return createElement("div", null, value);
}

describe("useThrottledText", () => {
	it("synchronously returns text on the render where enabled transitions false -> true or intervalMs <= 0", async () => {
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
		const observed: string[] = [];
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host as unknown as Element);
		try {
			await act(async () => {
				root.render(createElement(ThrottledTextProbe, { text: "", intervalMs: 32, enabled: false, observed }));
			});
			await act(async () => {
				root.render(
					createElement(ThrottledTextProbe, {
						text: "accumulated reasoning while collapsed",
						intervalMs: 32,
						enabled: false,
						observed,
					}),
				);
			});
			observed.length = 0;

			// Expanding (enabled: false -> true) must return the full text on the very first render, never "".
			await act(async () => {
				root.render(
					createElement(ThrottledTextProbe, {
						text: "accumulated reasoning while collapsed",
						intervalMs: 32,
						enabled: true,
						observed,
					}),
				);
			});
			expect(observed[0]).toBe("accumulated reasoning while collapsed");
			expect(observed).not.toContain("");

			// With intervalMs <= 0 and enabled, updates must also commit synchronously on the same render.
			observed.length = 0;
			await act(async () => {
				root.render(
					createElement(ThrottledTextProbe, {
						text: "finalized reasoning",
						intervalMs: 0,
						enabled: true,
						observed,
					}),
				);
			});
			expect(observed[0]).toBe("finalized reasoning");
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});
});
