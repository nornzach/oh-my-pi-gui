import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToolsStore } from "../../stores/tools";
import { useUiStore } from "../../stores/ui";
import { DiffPanel } from "./DiffPanel";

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
	useToolsStore.getState().reset();
	useSessionStore.getState().reset();
	useUiStore.setState({ diffScope: "current" });
});

describe("DiffPanel scope menu", () => {
	it("toggles the scope ContextMenu closed on repeat click of the scope button", async () => {
		useUiStore.setState({ diffScope: "current" });
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<DiffPanel />
				</I18nProvider>,
			);
		});

		const trigger = container.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement | null;
		expect(trigger).not.toBeNull();

		await act(async () => {
			trigger?.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
			trigger?.click();
		});
		expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

		// pointerdown + click on trigger toggles closed instead of pointerdown-close + click-reopen.
		await act(async () => {
			trigger?.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
			trigger?.click();
		});
		expect(document.body.querySelector('[role="menu"]')).toBeNull();
	});
});
