import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useToastStore } from "../../stores/toast";
import { AttachmentAnnotator } from "./AttachmentAnnotator";
import { ConfirmDialog } from "./ConfirmDialog";
import { CopyButton } from "./CopyButton";
import { Tabs } from "./Tabs";
import { TreeView } from "./TreeView";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
});

let container: HTMLElement | null = null;
let root: Root | null = null;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as globalThis.Element);
	await act(async () => {
		root?.render(<I18nProvider>{element}</I18nProvider>);
	});
	await flush();
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("ConfirmDialog busy-cancel guard", () => {
	it("blocks Cancel button, Escape, and backdrop dismissal while busy is true", async () => {
		const onCancel = vi.fn();
		const onConfirm = vi.fn();
		await mount(
			<ConfirmDialog
				open
				busy
				title="Delete item"
				message="This cannot be undone"
				onCancel={onCancel}
				onConfirm={onConfirm}
			/>,
		);

		const cancelBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel");
		const deleteBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Delete");
		expect(cancelBtn?.hasAttribute("disabled")).toBe(true);
		expect(deleteBtn?.hasAttribute("disabled")).toBe(true);

		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(esc, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => {
			document.dispatchEvent(esc);
		});
		const overlay = document.querySelector(".omp-dialog-overlay");
		const mouseDown = new Event("mousedown", { bubbles: true, cancelable: true });
		Object.defineProperty(mouseDown, "button", { value: 0 });
		await act(async () => {
			overlay?.dispatchEvent(mouseDown);
		});
		expect(onCancel).not.toHaveBeenCalled();
		expect(onConfirm).not.toHaveBeenCalled();
	});

	it("disables Confirm with confirmDisabled without blocking Cancel, Escape, or backdrop close", async () => {
		const onCancel = vi.fn();
		const onConfirm = vi.fn();
		await mount(
			<ConfirmDialog
				open
				confirmDisabled
				title="Install plugin"
				message="Waiting for sidecar"
				confirmLabel="Install"
				onCancel={onCancel}
				onConfirm={onConfirm}
			/>,
		);

		const cancelBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel");
		const confirmBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Install");
		expect(cancelBtn?.hasAttribute("disabled")).toBe(false);
		expect(confirmBtn?.hasAttribute("disabled")).toBe(true);

		await act(async () => {
			confirmBtn?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(onConfirm).not.toHaveBeenCalled();

		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(esc, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => {
			document.dispatchEvent(esc);
		});
		expect(onCancel).toHaveBeenCalledTimes(1);

		await act(async () => {
			cancelBtn?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(onCancel).toHaveBeenCalledTimes(2);
	});

	it("allows Cancel, Escape, and backdrop dismissal while busy when allowCancelWhileBusy is true", async () => {
		const onCancel = vi.fn();
		const onConfirm = vi.fn();
		await mount(
			<ConfirmDialog
				open
				busy
				allowCancelWhileBusy
				title="Reset bot"
				message="Reset in progress"
				confirmLabel="Reset"
				onCancel={onCancel}
				onConfirm={onConfirm}
			/>,
		);

		const cancelBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Cancel");
		const confirmBtn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Reset");
		expect(cancelBtn?.hasAttribute("disabled")).toBe(false);
		expect(confirmBtn?.hasAttribute("disabled")).toBe(true);

		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperties(esc, { key: { value: "Escape" }, isComposing: { value: false } });
		await act(async () => {
			document.dispatchEvent(esc);
		});
		const overlay = document.querySelector(".omp-dialog-overlay");
		const mouseDown = new Event("mousedown", { bubbles: true, cancelable: true });
		Object.defineProperty(mouseDown, "button", { value: 0 });
		await act(async () => {
			overlay?.dispatchEvent(mouseDown);
		});
		await act(async () => {
			cancelBtn?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		expect(onCancel).toHaveBeenCalledTimes(3);
		expect(onConfirm).not.toHaveBeenCalled();
	});
});

describe("CopyButton timer and unmount safety", () => {
	it("clears its reset timer on unmount and reports clipboard failures via toast", async () => {
		const writeText = vi.fn<(text: string) => Promise<void>>(async () => {
			throw new Error("clipboard denied");
		});
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		await mount(<CopyButton text="hello" />);
		const button = document.querySelector("button");
		await act(async () => {
			button?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		await flush();
		expect(useToastStore.getState().toasts.some(t => t.variant === "error")).toBe(true);

		writeText.mockResolvedValueOnce(undefined);
		await act(async () => {
			button?.dispatchEvent(new Event("click", { bubbles: true }));
		});
		await flush();
		expect(button?.textContent).toContain("Copied");

		// Unmount before the 1400ms reset fires — must clean up without throwing.
		await act(async () => {
			root?.unmount();
			root = null;
		});
	});
});

describe("Tabs and TreeView keyboard safety without CSS.escape", () => {
	it("navigates Tabs with ArrowLeft/ArrowRight even when activeId is disabled and CSS is undefined", async () => {
		const onChange = vi.fn();
		await mount(
			<Tabs
				activeId="disabled-tab"
				onChange={onChange}
				tabs={[
					{ id: "disabled-tab", label: "Disabled", disabled: true },
					{ id: "a", label: "Tab A" },
					{ id: "b", label: "Tab B" },
				]}
			/>,
		);
		const list = document.querySelector('[role="tablist"]');
		const arrowLeft = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(arrowLeft, "key", { value: "ArrowLeft" });
		await act(async () => {
			list?.dispatchEvent(arrowLeft);
		});
		await flush();
		expect(onChange).toHaveBeenCalledWith("b");
	});

	it("does not hijack Enter on nested buttons inside TreeView node labels", async () => {
		const onRowClick = vi.fn();
		const onInnerClick = vi.fn();
		await mount(
			<TreeView
				nodes={[
					{
						id: "node:1",
						label: (
							<button type="button" onClick={onInnerClick}>
								Inner
							</button>
						),
						onClick: onRowClick,
					},
				]}
			/>,
		);
		const inner = document.querySelector("button");
		const enter = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(enter, "key", { value: "Enter" });
		await act(async () => {
			inner?.dispatchEvent(enter);
		});
		expect(onRowClick).not.toHaveBeenCalled();
	});
});

describe("AttachmentAnnotator stroke & zero-rect safety", () => {
	it("guards zero-width canvas rects and ends strokes on pointerup without lostpointercapture", async () => {
		let loadedImage: {
			onload: (() => void) | null;
			naturalWidth: number;
			naturalHeight: number;
			src: string;
		} | null = null;
		class FakeImage {
			onload: (() => void) | null = null;
			onerror: (() => void) | null = null;
			naturalWidth = 100;
			naturalHeight = 50;
			#src = "";
			get src() {
				return this.#src;
			}
			set src(value: string) {
				this.#src = value;
				loadedImage = this;
			}
		}
		vi.stubGlobal("Image", FakeImage);
		const drawImage = vi.fn();
		const moveTo = vi.fn();
		const lineTo = vi.fn();
		const stroke = vi.fn();
		const beginPath = vi.fn();
		const fakeCtx = { drawImage, moveTo, lineTo, stroke, beginPath, lineWidth: 1, lineCap: "", strokeStyle: "" };
		const onSave = vi.fn();
		const onClose = vi.fn();

		await mount(
			<AttachmentAnnotator
				image={{
					preview: "data:image/png;base64,abc",
					content: { type: "image", mimeType: "image/png", data: "abc" },
				}}
				onSave={onSave}
				onClose={onClose}
			/>,
		);
		const canvas = document.querySelector("canvas") as unknown as {
			dispatchEvent: (event: Event) => boolean;
			getContext: (kind: string) => typeof fakeCtx;
			getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
			width: number;
			height: number;
		};
		canvas.getContext = () => fakeCtx;
		let rect = { left: 0, top: 0, width: 0, height: 0 };
		canvas.getBoundingClientRect = () => rect;

		await act(async () => {
			loadedImage?.onload?.();
		});

		const pointerEvent = (type: string, pointerId: number, clientX: number, clientY: number) => {
			const e = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperties(e, {
				button: { value: 0 },
				pointerId: { value: pointerId },
				clientX: { value: clientX },
				clientY: { value: clientY },
			});
			return e;
		};

		// Zero-dimension rect must be ignored without NaN lineTo.
		await act(async () => {
			canvas.dispatchEvent(pointerEvent("pointerdown", 1, 10, 10));
		});
		expect(stroke).not.toHaveBeenCalled();

		// Valid rect: first stroke finishes on pointerup (even without lostpointercapture),
		// allowing a second stroke to start cleanly.
		rect = { left: 0, top: 0, width: 100, height: 50 };
		await act(async () => {
			canvas.dispatchEvent(pointerEvent("pointerdown", 1, 10, 10));
			canvas.dispatchEvent(pointerEvent("pointerup", 1, 10, 10));
			canvas.dispatchEvent(pointerEvent("pointerdown", 2, 20, 20));
			canvas.dispatchEvent(pointerEvent("pointerup", 2, 20, 20));
		});
		expect(stroke).toHaveBeenCalledTimes(2);
	});
});
