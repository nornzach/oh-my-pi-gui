/**
 * An image in the conversation opens the viewer on click: the same image,
 * fitted first, zoomed by a click on it and back, and closed by Escape or a
 * click beside it. A click on the chat image never reaches the row it sits in.
 */

import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { ContextMenu } from "./ContextMenu";
import { ImageViewer, ZoomableImage } from "./ImageViewer";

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
(globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

const SRC = "data:image/png;base64,iVBORw0KGgo=";
let root: Root;
let container: HTMLElement;

function ViewerWithMenu({ closeViewer, closeMenu }: { closeViewer: () => void; closeMenu: () => void }) {
	const [viewerOpen, setViewerOpen] = useState(true);
	const [menuOpen, setMenuOpen] = useState(true);
	return (
		<>
			{viewerOpen && (
				<ImageViewer
					alt="chart"
					src={SRC}
					onClose={() => {
						closeViewer();
						setViewerOpen(false);
					}}
				/>
			)}
			{menuOpen && (
				<ContextMenu
					items={[{ id: "copy", label: "Copy image", onSelect: () => {} }]}
					x={10}
					y={10}
					onClose={() => {
						closeMenu();
						setMenuOpen(false);
					}}
				/>
			)}
		</>
	);
}

async function mount(onRowClick: () => void) {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container);
	await act(async () => {
		root.render(
			<I18nProvider>
				<div onClick={onRowClick}>
					<ZoomableImage alt="chart" src={SRC} />
				</div>
			</I18nProvider>,
		);
	});
}

const viewer = () => document.body.querySelector("[data-image-viewer]");
const zoomLevel = () => viewer()?.querySelector("[data-zoom-level]")?.textContent;

async function click(target: Element | null | undefined) {
	await act(async () => {
		target?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
	});
}

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
});

describe("ZoomableImage", () => {
	it("opens the image in the viewer, zooms it on click, and closes on Escape", async () => {
		const onRowClick = vi.fn();
		await mount(onRowClick);
		expect(viewer()).toBeNull();

		await click(container.querySelector("img"));
		expect(onRowClick).not.toHaveBeenCalled();
		expect(viewer()?.querySelector("img")?.getAttribute("src")).toBe(SRC);
		expect(zoomLevel()).toBe("100%");

		await click(viewer()?.querySelector("img"));
		expect(zoomLevel()).toBe("200%");
		await click(viewer()?.querySelector("img"));
		expect(zoomLevel()).toBe("100%");

		const escapeKey = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(escapeKey, "key", { value: "Escape" });
		await act(async () => {
			document.dispatchEvent(escapeKey);
		});
		expect(viewer()).toBeNull();
	});

	it("closes on a click beside the image but not on the image or its toolbar", async () => {
		await mount(() => {});
		await click(container.querySelector("img"));
		await click(viewer()?.querySelector("button[aria-label^='Zoom in']"));
		expect(viewer()).not.toBeNull();

		await click(viewer()?.querySelector("img")?.parentElement);
		expect(viewer()).toBeNull();
	});

	it("ends drag on pointerup without toggling zoom or leaving panning stuck, and ignores NaN wheel deltaY", async () => {
		await mount(() => {});
		await click(container.querySelector("img"));
		await click(viewer()?.querySelector("img"));
		expect(zoomLevel()).toBe("200%");

		const img = viewer()?.querySelector("img") as unknown as HTMLElement;
		const scroller = img.parentElement as unknown as HTMLElement & { scrollLeft: number; scrollTop: number };
		scroller.scrollLeft = 50;
		scroller.scrollTop = 50;

		const pointerEvent = (type: string, clientX: number, clientY: number) => {
			const e = new Event(type, { bubbles: true, cancelable: true });
			Object.defineProperties(e, {
				button: { value: 0 },
				pointerId: { value: 1 },
				clientX: { value: clientX },
				clientY: { value: clientY },
			});
			return e;
		};

		await act(async () => {
			img.dispatchEvent(pointerEvent("pointerdown", 100, 100));
			img.dispatchEvent(pointerEvent("pointermove", 120, 115));
			img.dispatchEvent(pointerEvent("pointerup", 120, 115));
		});
		expect(scroller.scrollLeft).toBe(30);
		expect(scroller.scrollTop).toBe(35);

		// Post-drag click must not zoom back out.
		await click(img);
		expect(zoomLevel()).toBe("200%");

		// Moving pointer after pointerup must not pan further.
		await act(async () => {
			img.dispatchEvent(pointerEvent("pointermove", 200, 200));
		});
		expect(scroller.scrollLeft).toBe(30);
		expect(scroller.scrollTop).toBe(35);

		// Non-finite wheel deltaY must not produce NaN%.
		const badWheel = new Event("wheel", { bubbles: true, cancelable: true });
		Object.defineProperties(badWheel, { ctrlKey: { value: true }, deltaY: { value: Number.NaN } });
		await act(async () => {
			scroller.dispatchEvent(badWheel);
		});
		expect(zoomLevel()).toBe("200%");
	});

	it("closes only an open ContextMenu on first Escape and closes ImageViewer on second Escape", async () => {
		const closeViewer = vi.fn();
		const closeMenu = vi.fn();
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container);
		await act(async () => {
			root.render(
				<I18nProvider>
					<ViewerWithMenu closeMenu={closeMenu} closeViewer={closeViewer} />
				</I18nProvider>,
			);
		});

		const fireEscape = async () => {
			const esc = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(esc, "key", { value: "Escape" });
			await act(async () => {
				document.dispatchEvent(esc);
			});
		};

		await fireEscape();
		expect(closeMenu).toHaveBeenCalledTimes(1);
		expect(closeViewer).not.toHaveBeenCalled();

		await fireEscape();
		expect(closeViewer).toHaveBeenCalledTimes(1);
	});
});
