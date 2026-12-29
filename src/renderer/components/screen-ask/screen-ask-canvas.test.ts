import { describe, expect, it, vi } from "vitest";
import {
	bakeScreenAskPixels,
	clampSelectionRect,
	computeRedactionOutputRect,
	normalizeSelectionRect,
	renderScreenAskToDataUrl,
	type ScreenAnnotation,
} from "./screen-ask-canvas";

describe("screen-ask pixel-baked crop & redaction", () => {
	it("crops strictly to selection and bakes opaque solid black pixels over redacted regions", () => {
		// 10x10 bright white image (255, 255, 255, 255) with a secret crimson block at (3..5, 3..5)
		const W = 10;
		const H = 10;
		const src = new Uint8ClampedArray(W * H * 4);
		for (let y = 0; y < H; y += 1) {
			for (let x = 0; x < W; x += 1) {
				const idx = (y * W + x) * 4;
				const isSecret = x >= 3 && x < 6 && y >= 3 && y < 6;
				src[idx] = isSecret ? 220 : 240;
				src[idx + 1] = isSecret ? 20 : 240;
				src[idx + 2] = isSecret ? 40 : 240;
				src[idx + 3] = 255;
			}
		}

		const selection = normalizeSelectionRect(2, 2, 8, 8, W, H);
		expect(selection).toEqual({ x: 2, y: 2, width: 6, height: 6 });

		const annotations: ScreenAnnotation[] = [
			{ id: "r1", kind: "redact", x1: 3, y1: 3, x2: 6, y2: 6 },
			{ id: "a1", kind: "arrow", x1: 2, y1: 2, x2: 7, y2: 7 },
		];

		const baked = bakeScreenAskPixels(src, W, H, selection, annotations);
		expect(baked.width).toBe(6);
		expect(baked.height).toBe(6);
		expect(baked.data.length).toBe(6 * 6 * 4);

		// Pixel (0,0) in cropped output corresponds to source (2,2) -> untouched background (240,240,240,255)
		expect(Array.from(baked.data.slice(0, 4))).toEqual([240, 240, 240, 255]);

		// Every pixel in (1..3, 1..3) of cropped output (= source 3..5, 3..5) MUST be pure opaque black [0,0,0,255]!
		for (let y = 1; y < 4; y += 1) {
			for (let x = 1; x < 4; x += 1) {
				const idx = (y * baked.width + x) * 4;
				expect(Array.from(baked.data.slice(idx, idx + 4))).toEqual([0, 0, 0, 255]);
			}
		}
	});

	it("conservatively rounds fractional redaction bounds so edge pixels never leak", () => {
		// Regression for P1-4: floor(min) + ceil(max - min) previously yielded x=10, w=10 ([10, 20)),
		// leaving pixel 20 (covering [20.0, 20.2]) unredacted!
		expect(computeRedactionOutputRect(10.9, 5.8, 20.2, 12.1, 100, 100)).toEqual({
			x: 10,
			y: 5,
			width: 11,
			height: 8,
		});
		// Reversed drag direction (x2 < x1, y2 < y1) and out-of-bounds clamping
		expect(computeRedactionOutputRect(20.2, 12.1, -3.4, 5.8, 20, 12)).toEqual({
			x: 0,
			y: 5,
			width: 20,
			height: 7,
		});

		// Pixel-level verification under fractional scaling (scaleX = 1.5, scaleY = 1.5):
		// Annotation CSS [7.266..13.466] * 1.5 = [10.9..20.2] MUST cover physical pixel x=20 completely.
		const W = 32;
		const H = 32;
		const src = new Uint8ClampedArray(W * H * 4);
		for (let i = 0; i < src.length; i += 4) {
			src[i] = 200;
			src[i + 1] = 10;
			src[i + 2] = 10;
			src[i + 3] = 255;
		}
		const baked = bakeScreenAskPixels(
			src,
			W,
			H,
			{ x: 0, y: 0, width: 20, height: 20 },
			[{ id: "r-frac", kind: "redact", x1: 10.9 / 1.5, y1: 5.8 / 1.5, x2: 20.2 / 1.5, y2: 12.1 / 1.5 }],
			1.5,
			1.5,
		);
		for (let y = 5; y <= 12; y += 1) {
			for (let x = 10; x <= 20; x += 1) {
				const idx = (y * baked.width + x) * 4;
				expect(Array.from(baked.data.slice(idx, idx + 4))).toEqual([0, 0, 0, 255]);
			}
		}

		// Verify renderScreenAskToDataUrl passes floor..ceil integer bounds under downscale < 1 (4096px -> 2048px, downscale = 0.5)
		const fillRectCalls: Array<[number, number, number, number]> = [];
		const mockCtx = {
			drawImage: vi.fn(),
			save: vi.fn(),
			restore: vi.fn(),
			fillRect: vi.fn((x: number, y: number, w: number, h: number) => {
				fillRectCalls.push([x, y, w, h]);
			}),
			strokeRect: vi.fn(),
			fillStyle: "",
			strokeStyle: "",
			globalAlpha: 1,
			lineWidth: 1,
		};
		const mockCanvas = {
			width: 0,
			height: 0,
			getContext: vi.fn(() => mockCtx),
			toDataURL: vi.fn(() => "data:image/png;base64,MOCK"),
		};
		const prevDocument = globalThis.document;
		(globalThis as unknown as { document: { createElement: (tag: string) => unknown } }).document = {
			createElement: () => mockCanvas,
		};
		try {
			// display 2048x1024, Retina 2x image 4096x2048 -> scaleX = 2, downscale = 0.5 -> mapX(css) = css
			// Use 3072x1536 image on 2048x1024 display -> scaleX = 1.5, sw = 3072, downscale = 2048/3072 = 2/3 -> mapX(css) = css
			// With annotation x1 = 10.9, x2 = 20.2, y1 = 5.8, y2 = 12.1 -> mapped [10.9..20.2] x [5.8..12.1] -> [10, 5, 11, 8]
			const url = renderScreenAskToDataUrl(
				{} as CanvasImageSource,
				3072,
				1536,
				2048,
				1024,
				{ x: 0, y: 0, width: 2048, height: 1024 },
				[{ id: "r-canvas", kind: "redact", x1: 10.9, y1: 5.8, x2: 20.2, y2: 12.1 }],
			);
			expect(url).toBe("data:image/png;base64,MOCK");
			expect(fillRectCalls).toEqual([[10, 5, 11, 8]]);
		} finally {
			(globalThis as unknown as { document: Document }).document = prevDocument;
		}
	});

	it("clamps selections cleanly within display bounds", () => {
		expect(clampSelectionRect({ x: -20, y: 950, width: 400, height: 200 }, 1920, 1080)).toEqual({
			x: 0,
			y: 880,
			width: 400,
			height: 200,
		});
	});
});
