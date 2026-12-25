import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { I18nProvider, translate } from "../../lib/i18n";
import { useUiStore } from "../../stores/ui";
import { ComposerEditorDialog } from "./ComposerEditorDialog";

const { document, window, Event, CustomEvent, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.CustomEvent = CustomEvent;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.Window = class FakeWindow {};
globals.IS_REACT_ACT_ENVIRONMENT = true;
const raf = (callback: () => void) => setTimeout(callback, 0) as unknown as number;
const cancelRaf = (id: number) => clearTimeout(id);
globals.requestAnimationFrame = raf;
globals.cancelAnimationFrame = cancelRaf;
(window as unknown as Record<string, unknown>).requestAnimationFrame = raf;
(window as unknown as Record<string, unknown>).cancelAnimationFrame = cancelRaf;
globals.Range = class {};
globals.MutationObserver = class {
	observe() {}
	disconnect() {}
	takeRecords() {
		return [];
	}
};
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};
if (typeof proto.scrollTop !== "number") proto.scrollTop = 0;
if (typeof proto.scrollLeft !== "number") proto.scrollLeft = 0;
if (typeof proto.scrollHeight !== "number") proto.scrollHeight = 100;
if (typeof proto.clientHeight !== "number") proto.clientHeight = 100;
if (typeof proto.offsetHeight !== "number") proto.offsetHeight = 100;
if (typeof proto.clientWidth !== "number") proto.clientWidth = 400;
if (typeof proto.offsetWidth !== "number") proto.offsetWidth = 400;
if (typeof proto.getBoundingClientRect !== "function") {
	proto.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 });
}
if (typeof proto.getClientRects !== "function") {
	proto.getClientRects = () => [];
}
const emptySelection = () => ({
	anchorNode: null,
	anchorOffset: 0,
	focusNode: null,
	focusOffset: 0,
	rangeCount: 0,
	isCollapsed: true,
	removeAllRanges: () => {},
	addRange: () => {},
});
if (typeof (window as unknown as Record<string, unknown>).getSelection !== "function") {
	(window as unknown as Record<string, unknown>).getSelection = emptySelection;
}
if (typeof (document as unknown as Record<string, unknown>).getSelection !== "function") {
	(document as unknown as Record<string, unknown>).getSelection = emptySelection;
}
if (typeof (document as unknown as Record<string, unknown>).hasFocus !== "function") {
	(document as unknown as Record<string, unknown>).hasFocus = () => true;
}
if (typeof (window as unknown as Record<string, unknown>).getComputedStyle !== "function") {
	(window as unknown as Record<string, unknown>).getComputedStyle = () => ({
		getPropertyValue: () => "",
		lineHeight: "18px",
		fontSize: "13px",
		direction: "ltr",
	});
}
if (typeof (document as unknown as Record<string, unknown>).createRange !== "function") {
	(document as unknown as Record<string, unknown>).createRange = () => ({
		setStart: () => {},
		setEnd: () => {},
		getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
		getClientRects: () => [],
	});
}

let container: HTMLElement | null = null;
let root: Root | null = null;
let openExternal: Mock<(text: string) => Promise<{ ok: boolean; text: string | null; error?: string }>>;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as unknown as Node);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<ComposerEditorDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	useUiStore.setState({ composerEditorInitial: "hello draft" });
	openExternal = vi.fn(async () => ({ ok: true, text: null }));
	(window as unknown as { omp: unknown }).omp = {
		editor: { openExternal },
	};
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ composerEditorInitial: null });
});

describe("ComposerEditorDialog", () => {
	it("catches rejected external editor IPC calls and blocks concurrent clicks", async () => {
		const pending = Promise.withResolvers<{ ok: boolean; text: string | null; error?: string }>();
		openExternal.mockReturnValueOnce(pending.promise);
		await mount();

		const extBtn = [...document.querySelectorAll("button")].find(btn =>
			btn.textContent?.includes(translate("editor.external")),
		);
		expect(extBtn).toBeDefined();
		await act(async () => {
			extBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			extBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		expect(openExternal).toHaveBeenCalledTimes(1);

		await act(async () => {
			pending.reject(new Error("external editor crashed"));
		});
		await flush();
		expect(document.body.textContent).toContain("external editor crashed");
	});
});
