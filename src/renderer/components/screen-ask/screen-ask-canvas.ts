export interface ScreenSelectionRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export type ScreenAnnotationKind = "arrow" | "rect" | "redact";

export interface ScreenAnnotation {
	id: string;
	kind: ScreenAnnotationKind;
	/** Coordinates in display CSS pixels relative to the full captured display origin (0, 0). */
	x1: number;
	y1: number;
	x2: number;
	y2: number;
	color?: string;
}

export const MIN_SELECTION_PX = 24;

export function normalizeSelectionRect(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	boundsWidth: number,
	boundsHeight: number,
): ScreenSelectionRect {
	const left = Math.max(0, Math.min(boundsWidth, Math.min(x1, x2)));
	const top = Math.max(0, Math.min(boundsHeight, Math.min(y1, y2)));
	const right = Math.max(0, Math.min(boundsWidth, Math.max(x1, x2)));
	const bottom = Math.max(0, Math.min(boundsHeight, Math.max(y1, y2)));
	return {
		x: Math.round(left),
		y: Math.round(top),
		width: Math.round(Math.max(0, right - left)),
		height: Math.round(Math.max(0, bottom - top)),
	};
}

export function clampSelectionRect(
	rect: ScreenSelectionRect,
	boundsWidth: number,
	boundsHeight: number,
): ScreenSelectionRect {
	const width = Math.max(1, Math.min(Math.round(rect.width), Math.max(1, Math.round(boundsWidth))));
	const height = Math.max(1, Math.min(Math.round(rect.height), Math.max(1, Math.round(boundsHeight))));
	const x = Math.max(0, Math.min(Math.round(rect.x), Math.max(0, Math.round(boundsWidth) - width)));
	const y = Math.max(0, Math.min(Math.round(rect.y), Math.max(0, Math.round(boundsHeight) - height)));
	return { x, y, width, height };
}

/**
 * Computes conservative integer pixel bounds for a redaction rectangle in output canvas
 * space: floors the minimum edge and ceils the maximum edge, clamped to `[0, outW]` / `[0, outH]`,
 * so fractional coordinates under `scaleFactor > 1` or `downscale < 1` never leak edge pixels.
 */
export function computeRedactionOutputRect(
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	outW: number,
	outH: number,
): ScreenSelectionRect {
	const rx1 = Math.max(0, Math.min(outW, Math.floor(Math.min(x1, x2))));
	const ry1 = Math.max(0, Math.min(outH, Math.floor(Math.min(y1, y2))));
	const rx2 = Math.max(0, Math.min(outW, Math.ceil(Math.max(x1, x2))));
	const ry2 = Math.max(0, Math.min(outH, Math.ceil(Math.max(y1, y2))));
	return {
		x: rx1,
		y: ry1,
		width: Math.max(0, rx2 - rx1),
		height: Math.max(0, ry2 - ry1),
	};
}

/**
 * Pure deterministic RGBA pixel baker used for both canvas-free verification tests
 * and exact pixel-level redaction guarantees:
 * - Crops strictly to `selection` (no pixels outside `selection` are included in output)
 * - Overwrites every pixel covered by a `"redact"` annotation with solid opaque RGB (alpha = 255)
 */
export function bakeScreenAskPixels(
	sourceRgba: Uint8ClampedArray,
	sourceWidth: number,
	sourceHeight: number,
	selection: ScreenSelectionRect,
	annotations: readonly ScreenAnnotation[],
	scaleX = 1,
	scaleY = 1,
	redactRgb: readonly [number, number, number] = [0, 0, 0],
): { width: number; height: number; data: Uint8ClampedArray } {
	const cropX = Math.max(0, Math.min(sourceWidth - 1, Math.round(selection.x * scaleX)));
	const cropY = Math.max(0, Math.min(sourceHeight - 1, Math.round(selection.y * scaleY)));
	const cropW = Math.max(1, Math.min(sourceWidth - cropX, Math.round(selection.width * scaleX)));
	const cropH = Math.max(1, Math.min(sourceHeight - cropY, Math.round(selection.height * scaleY)));

	const out = new Uint8ClampedArray(cropW * cropH * 4);
	for (let row = 0; row < cropH; row += 1) {
		const srcRowOffset = ((cropY + row) * sourceWidth + cropX) * 4;
		const dstRowOffset = row * cropW * 4;
		out.set(sourceRgba.subarray(srcRowOffset, srcRowOffset + cropW * 4), dstRowOffset);
	}

	// Bake every redact block directly into the cropped RGBA buffer (100% opaque solid fill).
	for (const ann of annotations) {
		if (ann.kind !== "redact") continue;
		const rect = computeRedactionOutputRect(
			ann.x1 * scaleX - cropX,
			ann.y1 * scaleY - cropY,
			ann.x2 * scaleX - cropX,
			ann.y2 * scaleY - cropY,
			cropW,
			cropH,
		);
		if (rect.width <= 0 || rect.height <= 0) continue;
		for (let y = rect.y; y < rect.y + rect.height; y += 1) {
			for (let x = rect.x; x < rect.x + rect.width; x += 1) {
				const idx = (y * cropW + x) * 4;
				out[idx] = redactRgb[0];
				out[idx + 1] = redactRgb[1];
				out[idx + 2] = redactRgb[2];
				out[idx + 3] = 255;
			}
		}
	}

	return { width: cropW, height: cropH, data: out };
}

function drawArrow(
	ctx: CanvasRenderingContext2D,
	x1: number,
	y1: number,
	x2: number,
	y2: number,
	color: string,
	strokeWidth: number,
): void {
	const dx = x2 - x1;
	const dy = y2 - y1;
	const len = Math.hypot(dx, dy);
	if (len < 2) return;
	const headLen = Math.max(10, Math.min(22, len * 0.28));
	const angle = Math.atan2(dy, dx);

	ctx.save();
	ctx.strokeStyle = color;
	ctx.fillStyle = color;
	ctx.lineWidth = strokeWidth;
	ctx.lineCap = "round";
	ctx.lineJoin = "round";

	ctx.beginPath();
	ctx.moveTo(x1, y1);
	ctx.lineTo(x2, y2);
	ctx.stroke();

	ctx.beginPath();
	ctx.moveTo(x2, y2);
	ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
	ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
	ctx.closePath();
	ctx.fill();
	ctx.restore();
}

/**
 * Exports ONLY the selected crop region with annotations & opaque pixel-baked redactions
 * directly onto an offscreen canvas PNG data URL. Original unredacted full-screen pixels
 * are never included in the output.
 */
export function renderScreenAskToDataUrl(
	image: CanvasImageSource,
	imageWidth: number,
	imageHeight: number,
	displayWidth: number,
	displayHeight: number,
	selection: ScreenSelectionRect,
	annotations: readonly ScreenAnnotation[],
): string {
	const scaleX = displayWidth > 0 ? imageWidth / displayWidth : 1;
	const scaleY = displayHeight > 0 ? imageHeight / displayHeight : 1;
	const sx = Math.max(0, Math.min(imageWidth - 1, Math.round(selection.x * scaleX)));
	const sy = Math.max(0, Math.min(imageHeight - 1, Math.round(selection.y * scaleY)));
	const sw = Math.max(1, Math.min(imageWidth - sx, Math.round(selection.width * scaleX)));
	const sh = Math.max(1, Math.min(imageHeight - sy, Math.round(selection.height * scaleY)));

	// Cap maximum export dimension at 2048px while preserving exact aspect ratio for fast upload & vision clarity.
	const maxDim = 2048;
	const downscale = Math.min(1, maxDim / Math.max(sw, sh));
	const outW = Math.max(1, Math.round(sw * downscale));
	const outH = Math.max(1, Math.round(sh * downscale));

	const canvas = document.createElement("canvas");
	canvas.width = outW;
	canvas.height = outH;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("Canvas 2D context unavailable.");

	ctx.drawImage(image, sx, sy, sw, sh, 0, 0, outW, outH);

	const mapX = (cssX: number) => (cssX * scaleX - sx) * downscale;
	const mapY = (cssY: number) => (cssY * scaleY - sy) * downscale;
	const strokeWidth = Math.max(2, Math.round(3 * downscale * ((scaleX + scaleY) / 2)));

	// Render vector callouts first, then opaque pixel-baked redactions LAST so nothing can leak beneath them.
	for (const ann of annotations) {
		if (ann.kind === "redact") continue;
		const color = ann.color || "#ef4444";
		if (ann.kind === "rect") {
			const rx = Math.min(mapX(ann.x1), mapX(ann.x2));
			const ry = Math.min(mapY(ann.y1), mapY(ann.y2));
			const rw = Math.abs(mapX(ann.x2) - mapX(ann.x1));
			const rh = Math.abs(mapY(ann.y2) - mapY(ann.y1));
			ctx.save();
			ctx.strokeStyle = color;
			ctx.lineWidth = strokeWidth;
			ctx.strokeRect(rx, ry, rw, rh);
			ctx.restore();
		} else if (ann.kind === "arrow") {
			drawArrow(ctx, mapX(ann.x1), mapY(ann.y1), mapX(ann.x2), mapY(ann.y2), color, strokeWidth);
		}
	}

	// Opaque solid pixel-baked redactions (always painted last over every layer).
	ctx.save();
	ctx.fillStyle = "#000000";
	ctx.globalAlpha = 1;
	for (const ann of annotations) {
		if (ann.kind !== "redact") continue;
		const rect = computeRedactionOutputRect(mapX(ann.x1), mapY(ann.y1), mapX(ann.x2), mapY(ann.y2), outW, outH);
		if (rect.width > 0 && rect.height > 0) {
			ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
		}
	}
	ctx.restore();

	return canvas.toDataURL("image/png");
}
