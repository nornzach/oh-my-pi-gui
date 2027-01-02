import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useBrowserStore } from "../../stores/browser";
import { useTabsStore } from "../../stores/tabs";
import { BrowserPanel } from "./BrowserPanel";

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
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	ResizeObserver: class {
		observe() {}
		disconnect() {}
	},
});

let container: HTMLElement | null = null;
let root: Root | null = null;

function reactProps(element: Element): Record<string, (...args: unknown[]) => void> {
	const key = Object.getOwnPropertyNames(element).find(name => name.startsWith("__reactProps$"));
	return key
		? ((element as unknown as Record<string, unknown>)[key] as Record<string, (...args: unknown[]) => void>)
		: {};
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	useBrowserStore.setState({ byTab: {} });
	useTabsStore.setState({ tabs: [], activeTabId: null });
	Reflect.deleteProperty(window, "omp");
	vi.restoreAllMocks();
});

describe("BrowserPanel address bar IME guard (UX-B05)", () => {
	it("prevents form submission on CJK IME Enter in the address input", async () => {
		const open = vi.fn(async () => null);
		const action = vi.fn(async () => null);
		Reflect.set(window, "omp", {
			browser: {
				getState: vi.fn(async () => null),
				setViewport: vi.fn(),
				capture: vi.fn(async () => null),
				open,
				action,
			},
			events: {
				onBrowserKey: () => () => {},
			},
		});
		useTabsStore.setState({
			tabs: [{ id: "tab-browser", cwd: "/work", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: "tab-browser",
		});

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<BrowserPanel />
				</I18nProvider>,
			);
		});

		const addressInput = container.querySelector('input[aria-label="Address"]');
		expect(addressInput).not.toBeNull();

		const composingPrevent = vi.fn();
		await act(async () => {
			reactProps(addressInput!).onKeyDown?.({
				key: "Enter",
				nativeEvent: { isComposing: true },
				currentTarget: addressInput,
				preventDefault: composingPrevent,
			});
		});
		expect(composingPrevent).toHaveBeenCalledTimes(1);
		expect(open).not.toHaveBeenCalled();

		const legacyPrevent = vi.fn();
		await act(async () => {
			reactProps(addressInput!).onKeyDown?.({
				key: "Enter",
				keyCode: 229,
				nativeEvent: { isComposing: false },
				currentTarget: addressInput,
				preventDefault: legacyPrevent,
			});
		});
		expect(legacyPrevent).toHaveBeenCalledTimes(1);
		expect(open).not.toHaveBeenCalled();
	});
});
