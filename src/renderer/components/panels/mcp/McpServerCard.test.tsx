import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RpcMcpServerInfo } from "../../../../shared/rpc-types";
import { I18nProvider } from "../../../lib/i18n";
import { registerDialogLayer } from "../../common/dialog-layer";
import { McpServerCard } from "./McpServerCard";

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

const SERVER: RpcMcpServerInfo = {
	name: "github",
	transport: "http",
	url: "https://mcp.github.test",
	status: "connected",
	enabled: true,
	authed: true,
	authState: "authorized",
	toolCount: 3,
	scope: "user",
};

describe("McpServerCard Escape handling", () => {
	let container: HTMLElement | null = null;
	let root: Root | null = null;

	afterEach(async () => {
		if (root) {
			await act(async () => root?.unmount());
			root = null;
		}
		container?.remove();
		container = null;
		document.body.replaceChildren();
		vi.restoreAllMocks();
	});

	function dispatchEsc(opts: { isComposing?: boolean; preventDefault?: boolean } = {}): KeyboardEvent {
		const event = new Event("keydown", { bubbles: true, cancelable: true }) as unknown as KeyboardEvent;
		Object.defineProperty(event, "key", { value: "Escape" });
		if (opts.isComposing) Object.defineProperty(event, "isComposing", { value: true });
		if (opts.preventDefault) event.preventDefault();
		act(() => {
			document.dispatchEvent(event);
		});
		return event;
	}

	it("ignores Escape during IME composition, when defaultPrevented, or when a dialog overlays a docked card", async () => {
		const onMenuClose = vi.fn();
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<McpServerCard
						busy={false}
						confirmingRemove={false}
						disabled={false}
						enabled={true}
						menuOpen={true}
						onCancelRemove={() => {}}
						onConfirmRemove={() => {}}
						onDismissTest={() => {}}
						onMenuAction={() => {}}
						onMenuClose={onMenuClose}
						onMenuToggle={() => {}}
						onReauthCancel={() => {}}
						reauth={null}
						server={SERVER}
						testing={false}
						testView={null}
					/>
				</I18nProvider>,
			);
		});

		dispatchEsc({ isComposing: true });
		expect(onMenuClose).not.toHaveBeenCalled();

		dispatchEsc({ preventDefault: true });
		expect(onMenuClose).not.toHaveBeenCalled();

		const overlay = document.createElement("div");
		overlay.setAttribute("role", "dialog");
		document.body.appendChild(overlay as never);
		dispatchEsc();
		expect(onMenuClose).not.toHaveBeenCalled();
		overlay.remove();

		const plain = dispatchEsc();
		expect(plain.defaultPrevented).toBe(true);
		expect(onMenuClose).toHaveBeenCalledTimes(1);
	});

	it("respects topmost dialog layering when hosted inside a dialog", async () => {
		const onMenuClose = vi.fn();
		const hostDialog = document.createElement("div") as unknown as HTMLElement;
		hostDialog.setAttribute("role", "dialog");
		container = document.createElement("div") as unknown as HTMLElement;
		hostDialog.appendChild(container as never);
		document.body.appendChild(hostDialog as never);
		const unregisterHost = registerDialogLayer(hostDialog);

		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<McpServerCard
						busy={false}
						confirmingRemove={false}
						disabled={false}
						enabled={true}
						menuOpen={true}
						onCancelRemove={() => {}}
						onConfirmRemove={() => {}}
						onDismissTest={() => {}}
						onMenuAction={() => {}}
						onMenuClose={onMenuClose}
						onMenuToggle={() => {}}
						onReauthCancel={() => {}}
						reauth={null}
						server={SERVER}
						testing={false}
						testView={null}
					/>
				</I18nProvider>,
			);
		});

		// A newer dialog opens on top of hostDialog: Escape must pass through to the newer dialog.
		const topDialog = document.createElement("div") as unknown as HTMLElement;
		topDialog.setAttribute("role", "dialog");
		document.body.appendChild(topDialog as never);
		const unregisterTop = registerDialogLayer(topDialog);
		dispatchEsc();
		expect(onMenuClose).not.toHaveBeenCalled();

		unregisterTop();
		topDialog.remove();

		// Once hostDialog is topmost again, Escape closes the card menu.
		dispatchEsc();
		expect(onMenuClose).toHaveBeenCalledTimes(1);
		unregisterHost();
		hostDialog.remove();
	});
});
