import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as exportSessionModule from "../../lib/export-session";
import { I18nProvider } from "../../lib/i18n";
import { useUiStore } from "../../stores/ui";
import { ExportSessionDialog } from "./ExportSessionDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};

let container: HTMLElement | null = null;
let root: Root | null = null;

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
				<ExportSessionDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	useUiStore.setState({ exportSessionOpen: true });
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ exportSessionOpen: false });
	vi.restoreAllMocks();
});

describe("ExportSessionDialog", () => {
	it("disables format buttons and checkboxes while exporting and blocks same-tick double-submit", async () => {
		const deferred = Promise.withResolvers<boolean>();
		const exportSpy = vi.spyOn(exportSessionModule, "exportSession").mockReturnValue(deferred.promise);
		await mount();

		const exportBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Export");
		expect(exportBtn).toBeDefined();
		await act(async () => {
			exportBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			exportBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		expect(exportSpy).toHaveBeenCalledTimes(1);

		const formatButtons = [...document.querySelectorAll("button[aria-pressed]")] as unknown as HTMLButtonElement[];
		expect(formatButtons.length).toBeGreaterThan(0);
		expect(formatButtons.every(btn => btn.disabled)).toBe(true);

		const checkboxes = [...document.querySelectorAll('input[type="checkbox"]')] as unknown as HTMLInputElement[];
		expect(checkboxes.length).toBe(2);
		expect(checkboxes.every(box => box.disabled)).toBe(true);

		await act(async () => {
			deferred.resolve(true);
		});
		await flush();
		expect(useUiStore.getState().exportSessionOpen).toBe(false);
	});
});
