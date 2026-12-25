import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { type TabSearchEntry, TabSearchMenu } from "./TabSearchMenu";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(window as unknown as Record<string, number>, { innerWidth: 1280, innerHeight: 800 });
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

let container: HTMLElement;
let root: Root;

const ENTRIES: TabSearchEntry[] = [
	{ tabId: "tab-1", labels: ["Alpha"], detail: "repo", current: true },
	{ tabId: "tab-2", labels: ["Beta"], detail: "repo", current: false },
	{ tabId: "tab-3", labels: ["Gamma"], detail: "repo", current: false },
];

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
});

describe("TabSearchMenu", () => {
	it("clamps activeIndex when entries shrink so Enter still selects the remaining item", async () => {
		const onPick = vi.fn();
		const onClose = vi.fn();
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as globalThis.Element);

		const renderEntries = (entries: readonly TabSearchEntry[]) =>
			act(async () => {
				root.render(
					<I18nProvider>
						<TabSearchMenu x={20} y={40} entries={entries} onPick={onPick} onClose={onClose} />
					</I18nProvider>,
				);
			});

		await renderEntries(ENTRIES);
		const dialog = document.querySelector('[role="dialog"]') as unknown as HTMLElement;
		// Move selection to index 2 ("Gamma")
		await act(async () => {
			dialog.dispatchEvent(
				Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "ArrowDown" }),
			);
			dialog.dispatchEvent(
				Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "ArrowDown" }),
			);
		});
		// Now entries shrink to 1 item while menu is open
		await renderEntries([ENTRIES[0]!]);
		await act(async () => {
			dialog.dispatchEvent(
				Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" }),
			);
		});
		expect(onPick).toHaveBeenCalledWith("tab-1");
	});

	it("restores focus on Escape dismissal but does not steal focus on outside pointerdown", async () => {
		const trigger = document.createElement("button") as unknown as HTMLElement;
		const focusSpy = vi.spyOn(trigger, "focus");
		document.body.appendChild(trigger as never);
		Object.defineProperty(document, "activeElement", { configurable: true, get: () => trigger });

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as globalThis.Element);

		let open = true;
		const renderMenu = () =>
			act(async () => {
				root.render(
					<I18nProvider>
						{open ? (
							<TabSearchMenu
								x={20}
								y={40}
								trigger={trigger}
								entries={ENTRIES}
								onPick={() => {}}
								onClose={() => {
									open = false;
								}}
							/>
						) : null}
					</I18nProvider>,
				);
			});

		await renderMenu();
		// Outside click closes and unmounts without stealing focus back to trigger.
		await act(async () => {
			document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
		});
		expect(open).toBe(false);
		await renderMenu();
		expect(focusSpy).not.toHaveBeenCalled();

		// Escape closes and restores focus to the trigger.
		open = true;
		await renderMenu();
		const dialog = document.querySelector('[role="dialog"]') as unknown as HTMLElement;
		await act(async () => {
			dialog.dispatchEvent(
				Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }),
			);
		});
		expect(open).toBe(false);
		await renderMenu();
		expect(focusSpy).toHaveBeenCalledTimes(1);

		trigger.remove();
	});
});
