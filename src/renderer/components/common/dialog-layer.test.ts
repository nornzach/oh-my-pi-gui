import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it } from "vitest";
import {
	hasBlockingPopup,
	isTopmostDialog,
	isTopmostFloatingLayer,
	registerDialogLayer,
	registerFloatingLayer,
} from "./dialog-layer";

const parsed = parseHTML("<html><body></body></html>");
Object.assign(globalThis, {
	document: parsed.document,
	HTMLElement: parsed.HTMLElement,
});

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	parsed.document.body.replaceChildren();
});

describe("dialog interaction layers", () => {
	it("uses open order instead of DOM order for nested overlays", () => {
		const palette = parsed.document.createElement("div");
		palette.setAttribute("role", "dialog");
		const settings = parsed.document.createElement("div");
		settings.setAttribute("role", "dialog");

		// Settings is later in DOM because it is portalled, but the palette is
		// opened afterward and must be the only layer allowed to consume Escape.
		parsed.document.body.append(palette, settings);
		cleanups.push(registerDialogLayer(settings));
		const closePalette = registerDialogLayer(palette);
		cleanups.push(closePalette);

		expect(isTopmostDialog(palette)).toBe(true);
		expect(isTopmostDialog(settings)).toBe(false);

		closePalette();
		expect(isTopmostDialog(settings)).toBe(true);
	});

	it("hasBlockingPopup ignores data-yields-to-dialog popups and popups inside lower dialogs", () => {
		const lowerDialog = parsed.document.createElement("div");
		lowerDialog.setAttribute("role", "dialog");
		const lowerListbox = parsed.document.createElement("div");
		lowerListbox.setAttribute("role", "listbox");
		lowerDialog.appendChild(lowerListbox);

		const topDialog = parsed.document.createElement("div");
		topDialog.setAttribute("role", "dialog");

		const yieldingMenu = parsed.document.createElement("div");
		yieldingMenu.setAttribute("role", "menu");
		yieldingMenu.setAttribute("data-yields-to-dialog", "");

		const yieldingListbox = parsed.document.createElement("div");
		yieldingListbox.setAttribute("role", "listbox");
		yieldingListbox.setAttribute("data-yields-to-dialog", "");

		parsed.document.body.append(lowerDialog, topDialog, yieldingMenu, yieldingListbox);

		// Neither lowerDialog's listbox nor yielding background popups block topDialog.
		expect(hasBlockingPopup(topDialog)).toBe(false);
		expect(hasBlockingPopup(topDialog, { includeListbox: true })).toBe(false);

		// A listbox opened inside topDialog itself blocks topDialog when includeListbox is true.
		const ownListbox = parsed.document.createElement("div");
		ownListbox.setAttribute("role", "listbox");
		topDialog.appendChild(ownListbox);
		expect(hasBlockingPopup(topDialog)).toBe(false);
		expect(hasBlockingPopup(topDialog, { includeListbox: true })).toBe(true);
		ownListbox.remove();

		// A portaled ContextMenu on document.body (outside any dialog, without data-yields-to-dialog) blocks topDialog.
		const contextMenu = parsed.document.createElement("div");
		contextMenu.setAttribute("role", "menu");
		parsed.document.body.appendChild(contextMenu);
		expect(hasBlockingPopup(topDialog)).toBe(true);
	});

	it("hasBlockingPopup recognizes data-escape-popup in both modes and honors options.ignore", () => {
		const lowerDialog = parsed.document.createElement("div");
		lowerDialog.setAttribute("role", "dialog");
		const lowerPopup = parsed.document.createElement("div");
		lowerPopup.setAttribute("data-escape-popup", "");
		lowerDialog.appendChild(lowerPopup);

		const topDialog = parsed.document.createElement("div");
		topDialog.setAttribute("role", "dialog");

		const yieldingPopup = parsed.document.createElement("div");
		yieldingPopup.setAttribute("data-escape-popup", "");
		yieldingPopup.setAttribute("data-yields-to-dialog", "");

		parsed.document.body.append(lowerDialog, topDialog, yieldingPopup);

		// Neither lowerDialog's popup nor a yielding popup blocks topDialog.
		expect(hasBlockingPopup(topDialog)).toBe(false);
		expect(hasBlockingPopup(topDialog, { includeListbox: true })).toBe(false);

		// A data-escape-popup inside topDialog blocks in both default and includeListbox modes
		// (even with no role="listbox" child), while options.ignore skips popups inside itself.
		const selectWrapper = parsed.document.createElement("div");
		const dropdown = parsed.document.createElement("div");
		dropdown.setAttribute("data-escape-popup", "");
		selectWrapper.appendChild(dropdown);
		topDialog.appendChild(selectWrapper);

		expect(hasBlockingPopup(topDialog)).toBe(true);
		expect(hasBlockingPopup(topDialog, { includeListbox: true })).toBe(true);
		expect(hasBlockingPopup(topDialog, { ignore: selectWrapper })).toBe(false);
		expect(hasBlockingPopup(topDialog, { includeListbox: true, ignore: selectWrapper })).toBe(false);

		// Another blocking popup (e.g. a portaled ContextMenu) outside `ignore` still blocks.
		const contextMenu = parsed.document.createElement("div");
		contextMenu.setAttribute("role", "menu");
		parsed.document.body.appendChild(contextMenu);
		expect(hasBlockingPopup(topDialog, { ignore: selectWrapper })).toBe(true);
	});

	it("registered floating [role='dialog'] popovers never block isTopmostDialog and auto-dismiss on modal open (UX-B03)", () => {
		const modal = parsed.document.createElement("div");
		modal.setAttribute("role", "dialog");
		const floatingPopover = parsed.document.createElement("div");
		floatingPopover.setAttribute("role", "dialog");
		const trigger = parsed.document.createElement("button");
		const onDismiss = () => {
			dismissCount += 1;
		};
		let dismissCount = 0;

		// Floating popover is open first and owns Escape while no modal is open.
		parsed.document.body.append(trigger, floatingPopover);
		cleanups.push(registerFloatingLayer(floatingPopover, trigger, onDismiss));
		expect(isTopmostFloatingLayer(floatingPopover)).toBe(true);

		// Even when the modal is inserted earlier in DOM than the floating popover,
		// the floating popover must never hijack isTopmostDialog from a registered modal.
		parsed.document.body.insertBefore(modal, floatingPopover);
		const unregisterModal = registerDialogLayer(modal);
		cleanups.push(unregisterModal);
		expect(dismissCount).toBe(1);
		expect(isTopmostDialog(modal)).toBe(true);
		expect(isTopmostFloatingLayer(floatingPopover)).toBe(false);

		unregisterModal();
		modal.remove();
		expect(isTopmostFloatingLayer(floatingPopover)).toBe(true);
	});
});
