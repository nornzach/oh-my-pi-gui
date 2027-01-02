// DOM order is not a reliable overlay order: some dialogs render in-place and
// others portal to document.body. Track mount/open order explicitly so an
// overlay opened from Settings owns Escape even when Settings is later in DOM.
const dialogLayers: HTMLElement[] = [];

interface FloatingLayerEntry {
	panel: HTMLElement;
	anchor: HTMLElement | null;
	ownerDialog: HTMLElement | null;
	onDismiss?: () => void;
}

const floatingLayers: FloatingLayerEntry[] = [];

function safeClosest(node: Element | HTMLElement | null | undefined, selector: string): HTMLElement | null {
	return node && typeof node.closest === "function" ? node.closest<HTMLElement>(selector) : null;
}

function safeContains(parent: HTMLElement | null | undefined, child: Node | null | undefined): boolean {
	return Boolean(parent && child && typeof parent.contains === "function" && parent.contains(child));
}

function safeQueryAll(selector: string): ArrayLike<HTMLElement> {
	return typeof document !== "undefined" && typeof document.querySelectorAll === "function"
		? document.querySelectorAll<HTMLElement>(selector)
		: [];
}

function pruneDisconnectedFloatingLayers(keepPanel?: HTMLElement | null): void {
	for (let index = floatingLayers.length - 1; index >= 0; index--) {
		const entry = floatingLayers[index];
		if (entry && entry.panel.isConnected === false && entry.panel !== keepPanel) {
			floatingLayers.splice(index, 1);
		}
	}
}

function isRegisteredFloatingPanel(element: HTMLElement): boolean {
	return floatingLayers.some(entry => entry.panel === element || safeContains(entry.panel, element));
}

function findTopmostDomDialog(): HTMLElement | undefined {
	const dialogs = safeQueryAll('[role="dialog"]');
	for (let index = dialogs.length - 1; index >= 0; index--) {
		const candidate = dialogs[index];
		if (!candidate || isRegisteredFloatingPanel(candidate)) continue;
		return candidate;
	}
	return undefined;
}

function resolveTopmostDialogElement(): HTMLElement | null {
	pruneDisconnectedFloatingLayers();
	let registeredTop: HTMLElement | undefined;
	for (let index = dialogLayers.length - 1; index >= 0; index--) {
		const candidate = dialogLayers[index];
		if (candidate && !candidate.isConnected) {
			dialogLayers.splice(index, 1);
			continue;
		}
		registeredTop = candidate;
		break;
	}
	const domTop = findTopmostDomDialog();
	if (domTop && !dialogLayers.includes(domTop)) return domTop;
	return registeredTop ?? domTop ?? null;
}

/**
 * Register an open portaled floating popover/listbox (e.g. `ModelValueSelect`)
 * anchored to `anchor`. Associates the portal with its enclosing `[role="dialog"]`
 * (if any) for Escape priority, Tab focus-trap allowance, and automatic dismissal
 * when a new dialog layer opens above it.
 */
export function registerFloatingLayer(
	panel: HTMLElement | null,
	anchor: HTMLElement | null,
	onDismiss?: () => void,
): () => void {
	if (!panel) return () => {};
	pruneDisconnectedFloatingLayers(panel);
	const ownerDialog = safeClosest(anchor, '[role="dialog"]');
	const existing = floatingLayers.findIndex(entry => entry.panel === panel);
	if (existing >= 0) floatingLayers.splice(existing, 1);
	floatingLayers.push({ panel, anchor, ownerDialog, onDismiss });
	return () => {
		const index = floatingLayers.findIndex(entry => entry.panel === panel);
		if (index >= 0) floatingLayers.splice(index, 1);
	};
}

/**
 * Whether `panel` is the active LIFO floating layer for the currently active
 * interaction surface (not covered by a newer dialog or newer floating layer).
 */
export function isTopmostFloatingLayer(panel: HTMLElement | null): boolean {
	if (!panel) return false;
	pruneDisconnectedFloatingLayers(panel);
	const topFloating = floatingLayers[floatingLayers.length - 1];
	if (!topFloating || topFloating.panel !== panel) return false;
	const topDialog = resolveTopmostDialogElement();
	return topFloating.ownerDialog === topDialog;
}

/** Return the `[data-floating-portal]` owned by `dialog` that contains `node`, if any. */
export function floatingPortalForDialog(dialog: HTMLElement | null, node: Node | null): HTMLElement | null {
	if (!dialog || !node) return null;
	pruneDisconnectedFloatingLayers();
	for (let index = floatingLayers.length - 1; index >= 0; index--) {
		const entry = floatingLayers[index];
		if (entry && entry.ownerDialog === dialog && safeContains(entry.panel, node)) {
			return entry.panel;
		}
	}
	if (typeof Element !== "undefined" && node instanceof Element) {
		const rawPortal = safeClosest(node, "[data-floating-portal]");
		if (rawPortal && !floatingLayers.some(entry => entry.panel === rawPortal) && isTopmostDialog(dialog)) {
			return rawPortal;
		}
	}
	return null;
}

/**
 * The one z-index tier every blocking dialog overlay shares. App surfaces
 * (Settings, PR Center) sit at z-50, floaters at z-70…z-100; a same-z surface
 * portaled to body after a dialog paints over it and makes the prompt
 * invisible and unclickable — dialogs must outrank all of them. Floaters open
 * while a dialog is up end up under its backdrop, which is correct: the modal
 * owns the interaction, and the floater's outside-pointerdown listener still
 * fires through the document.
 */
export const DIALOG_OVERLAY_Z = "z-[120]";

/**
 * Composer slide-up overlays (completion list, paste menu, history search)
 * share the column's stacking context with the transcript, where dock cards
 * scroll a sticky header at z-20 under them. They must outrank that chrome or
 * the header paints over the list (#73).
 */
export const COLUMN_SLIDEUP_Z = "z-30";

export const DIALOG_FOCUSABLE =
	'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function trapDialogTab(event: KeyboardEvent, dialog: HTMLElement | null): void {
	if (event.key !== "Tab" || !dialog) return;
	const active = document.activeElement;
	const ownedPortal = floatingPortalForDialog(dialog, active);
	if (ownedPortal) {
		const portalItems = ownedPortal.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE);
		const pFirst = portalItems[0];
		const pLast = portalItems[portalItems.length - 1];
		if (!pFirst) {
			event.preventDefault();
			ownedPortal.focus();
			return;
		}
		if (active === ownedPortal || active === (event.shiftKey ? pFirst : pLast)) {
			event.preventDefault();
			((event.shiftKey ? pLast : pFirst) ?? ownedPortal).focus();
		}
		return;
	}
	const items = dialog.querySelectorAll<HTMLElement>(DIALOG_FOCUSABLE);
	const first = items[0];
	const last = items[items.length - 1];
	if (!first || active === dialog || !dialog.contains(active) || active === (event.shiftKey ? first : last)) {
		event.preventDefault();
		((event.shiftKey ? last : first) ?? dialog).focus();
	}
}

// Where each dialog sends focus back to when it closes.
const restoreTargets = new WeakMap<HTMLElement, HTMLElement | null>();

/**
 * Records and returns where a dialog opening now sends focus back to. One
 * dialog that hands over to another (a picker opening an editor, and back)
 * closes in the same commit, so focus still sits on a control inside the
 * closing one, which is about to go: take that dialog's own target instead.
 */
export function handOffRestoreTarget(dialog: HTMLElement | null, active: HTMLElement | null): HTMLElement | null {
	let target = active;
	for (let hops = 0; hops < 8 && target; hops++) {
		let owner: HTMLElement | null = target;
		while (owner && !restoreTargets.has(owner)) owner = owner.parentElement;
		if (!owner || dialogLayers.includes(owner)) break;
		target = restoreTargets.get(owner) ?? null;
	}
	if (dialog) restoreTargets.set(dialog, target);
	return target;
}

/** Register a visible dialog as the newest interaction layer. */
export function registerDialogLayer(dialog: HTMLElement | null): () => void {
	if (!dialog) return () => {};
	// Dismiss any open floating popovers anchored behind this newly opened dialog
	// so underlying dropdowns never float over or compete with a newer modal.
	pruneDisconnectedFloatingLayers();
	for (const entry of [...floatingLayers]) {
		if (entry.ownerDialog !== dialog && (!entry.anchor || !safeContains(dialog, entry.anchor))) {
			entry.onDismiss?.();
		}
	}
	const existing = dialogLayers.lastIndexOf(dialog);
	if (existing >= 0) dialogLayers.splice(existing, 1);
	dialogLayers.push(dialog);
	return () => {
		const index = dialogLayers.lastIndexOf(dialog);
		if (index >= 0) dialogLayers.splice(index, 1);
	};
}

/** Whether this dialog is the most recently opened visible interaction layer. */
export function isTopmostDialog(dialog: HTMLElement | null): boolean {
	if (!dialog) return false;
	pruneDisconnectedFloatingLayers();
	let registeredTop: HTMLElement | undefined;
	for (let index = dialogLayers.length - 1; index >= 0; index--) {
		const candidate = dialogLayers[index];
		// React removes a portal before running its effect cleanup. Keep the
		// queried layer long enough for that cleanup to decide whether focus
		// should return to its trigger.
		if (!candidate.isConnected && candidate !== dialog) {
			dialogLayers.splice(index, 1);
			continue;
		}
		registeredTop = candidate;
		break;
	}
	const domTop = findTopmostDomDialog();
	// A legacy/custom dialog that has not adopted registration still covers
	// registered layers when it is appended above them.
	if (domTop && !dialogLayers.includes(domTop)) return domTop === dialog;
	if (registeredTop) return registeredTop === dialog;
	return domTop === dialog;
}

/**
 * Whether an open menu, escape-owning popup (`data-escape-popup`), or (when
 * `includeListbox` is true) an open listbox should consume Escape ahead of
 * `ownDialog`.
 *
 * Skips popups marked `data-yields-to-dialog` (background controls that yield
 * to any open dialog), popups contained by `options.ignore` (so a popup can
 * check for *other* popups without blocking itself), and popups owned by a
 * *different* `[role="dialog"]` (e.g. a lower dialog's listbox sitting beneath
 * the topmost modal).
 */
export function hasBlockingPopup(
	ownDialog: HTMLElement | null,
	options?: { includeListbox?: boolean; ignore?: HTMLElement | null },
): boolean {
	pruneDisconnectedFloatingLayers();
	const selector = options?.includeListbox
		? '[role="menu"]:not([data-yields-to-dialog]), [data-escape-popup]:not([data-yields-to-dialog]), [role="listbox"]:not([data-yields-to-dialog])'
		: '[role="menu"]:not([data-yields-to-dialog]), [data-escape-popup]:not([data-yields-to-dialog])';
	for (const popup of Array.from(safeQueryAll(selector))) {
		if (safeContains(options?.ignore, popup)) continue;
		const registered = floatingLayers.find(entry => entry.panel === popup || safeContains(entry.panel, popup));
		if (registered) {
			if (registered.anchor && safeContains(options?.ignore, registered.anchor)) continue;
			if (registered.ownerDialog === ownDialog) return true;
			continue;
		}
		const owner = safeClosest(popup, '[role="dialog"]');
		if (!owner || owner === ownDialog) return true;
	}
	return false;
}
