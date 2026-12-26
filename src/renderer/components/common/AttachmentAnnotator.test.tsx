import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import type { ComposerImage } from "../../stores/composer";
import { AttachmentAnnotator } from "./AttachmentAnnotator";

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

const PNG_DATA = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const SAMPLE_IMAGE: ComposerImage = {
	preview: `data:image/png;base64,${PNG_DATA}`,
	content: { type: "image", mimeType: "image/png", data: PNG_DATA },
};

let root: Root | null = null;
let container: HTMLElement | null = null;

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

function stubImageLoad(): () => void {
	let triggerLoad: (() => void) | null = null;
	class MockImage {
		naturalWidth = 10;
		naturalHeight = 10;
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		set src(_value: string) {
			triggerLoad = () => this.onload?.();
		}
	}
	vi.stubGlobal("Image", MockImage);
	return () => triggerLoad?.();
}

function stubFileReader(): void {
	class MockFileReader {
		result: string | null = null;
		onload: (() => void) | null = null;
		onerror: (() => void) | null = null;
		readAsDataURL(_blob: Blob) {
			this.result = `data:image/png;base64,${PNG_DATA}`;
			queueMicrotask(() => this.onload?.());
		}
	}
	vi.stubGlobal("FileReader", MockFileReader);
}

function stubCanvas(canvas: HTMLCanvasElement, mode: "toBlob" | "toDataURL"): { toBlobSpy: Mock } {
	const ctx = {
		drawImage: vi.fn(),
		beginPath: vi.fn(),
		moveTo: vi.fn(),
		lineTo: vi.fn(),
		stroke: vi.fn(),
		lineWidth: 1,
		lineCap: "round",
		strokeStyle: "#000",
	};
	Object.defineProperty(canvas, "getContext", { configurable: true, value: () => ctx });
	Object.defineProperty(canvas, "getBoundingClientRect", {
		configurable: true,
		value: () => ({ left: 0, top: 0, width: 10, height: 10, right: 10, bottom: 10 }),
	});
	const toBlobSpy = vi.fn((cb: (blob: Blob | null) => void) => {
		cb(new Blob(["png-bytes"], { type: "image/png" }));
	});
	Object.defineProperty(canvas, "toBlob", {
		configurable: true,
		value: mode === "toBlob" ? toBlobSpy : undefined,
	});
	Object.defineProperty(canvas, "toDataURL", {
		configurable: true,
		value: () => `data:image/png;base64,${PNG_DATA}`,
	});
	return { toBlobSpy };
}

describe("AttachmentAnnotator save path", () => {
	it("prefers async canvas.toBlob over sync toDataURL when available", async () => {
		const triggerLoad = stubImageLoad();
		stubFileReader();
		const onSave = vi.fn();
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<AttachmentAnnotator image={SAMPLE_IMAGE} onSave={onSave} onClose={() => {}} />
				</I18nProvider>,
			);
		});
		const canvas = document.querySelector("canvas") as unknown as HTMLCanvasElement;
		const { toBlobSpy } = stubCanvas(canvas, "toBlob");
		await act(async () => {
			triggerLoad();
		});
		await act(async () => {
			const down = new Event("pointerdown", { bubbles: true }) as PointerEvent;
			Object.assign(down, { button: 0, pointerId: 1, clientX: 2, clientY: 2 });
			canvas.dispatchEvent(down);
		});
		const saveBtn = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent === "Save");
		expect(saveBtn).toBeDefined();
		await act(async () => {
			(saveBtn as unknown as HTMLButtonElement).click();
			await Promise.resolve();
		});

		expect(toBlobSpy).toHaveBeenCalledTimes(1);
		expect(onSave).toHaveBeenCalledTimes(1);
		const saved = onSave.mock.calls[0]?.[0] as ComposerImage;
		expect(saved.content.mimeType).toBe("image/png");
		expect(saved.content.data).toBe(PNG_DATA);
	});

	it("falls back to canvas.toDataURL when toBlob is absent", async () => {
		const triggerLoad = stubImageLoad();
		const onSave = vi.fn();
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<AttachmentAnnotator image={SAMPLE_IMAGE} onSave={onSave} onClose={() => {}} />
				</I18nProvider>,
			);
		});
		const canvas = document.querySelector("canvas") as unknown as HTMLCanvasElement;
		stubCanvas(canvas, "toDataURL");
		await act(async () => {
			triggerLoad();
		});
		await act(async () => {
			const down = new Event("pointerdown", { bubbles: true }) as PointerEvent;
			Object.assign(down, { button: 0, pointerId: 1, clientX: 2, clientY: 2 });
			canvas.dispatchEvent(down);
		});
		const saveBtn = Array.from(document.querySelectorAll("button")).find(btn => btn.textContent === "Save");
		await act(async () => {
			(saveBtn as unknown as HTMLButtonElement).click();
		});

		expect(onSave).toHaveBeenCalledTimes(1);
		expect(onSave.mock.calls[0]?.[0]).toMatchObject({
			content: { type: "image", mimeType: "image/png", data: PNG_DATA },
		});
	});
});
