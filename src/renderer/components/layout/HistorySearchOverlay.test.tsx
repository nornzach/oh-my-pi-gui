import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { registerDialogLayer } from "../common/dialog-layer";
import { Modal } from "../common/Modal";
import { HistorySearchOverlay } from "./HistorySearchOverlay";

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

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
});

describe("HistorySearchOverlay", () => {
	it("yields Escape to an overlying Modal and closes on the next Escape", async () => {
		const closeOverlay = vi.fn();
		const closeModal = vi.fn();
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		const renderState = async (modalOpen: boolean) => {
			await act(async () => {
				root?.render(
					<I18nProvider>
						<HistorySearchOverlay cwd="/work" onClose={closeOverlay} onSelect={() => {}} />
						<Modal open={modalOpen} onClose={closeModal} title="Overlay">
							<button type="button">Inside</button>
						</Modal>
					</I18nProvider>,
				);
			});
		};

		await renderState(true);
		const esc1 = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc1, "key", { value: "Escape" });
		await act(async () => {
			document.dispatchEvent(esc1);
		});
		expect(closeModal).toHaveBeenCalledTimes(1);
		expect(closeOverlay).not.toHaveBeenCalled();

		await renderState(false);
		const esc2 = new Event("keydown", { bubbles: true, cancelable: true });
		Object.defineProperty(esc2, "key", { value: "Escape" });
		await act(async () => {
			document.dispatchEvent(esc2);
		});
		expect(closeOverlay).toHaveBeenCalledTimes(1);
	});

	it("closes cleanly when it is the topmost layer above another registered popover dialog", async () => {
		const lowerPopover = document.createElement("div") as unknown as HTMLElement;
		lowerPopover.setAttribute("role", "dialog");
		document.body.appendChild(lowerPopover as never);
		const unregisterLower = registerDialogLayer(lowerPopover);

		const closeOverlay = vi.fn();
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		try {
			await act(async () => {
				root?.render(
					<I18nProvider>
						<HistorySearchOverlay cwd="/work" onClose={closeOverlay} onSelect={() => {}} />
					</I18nProvider>,
				);
			});

			const esc = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(esc, "key", { value: "Escape" });
			await act(async () => {
				document.dispatchEvent(esc);
			});
			expect(closeOverlay).toHaveBeenCalledTimes(1);
		} finally {
			unregisterLower();
			lowerPopover.remove();
		}
	});
});
