import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { readFormDraft, useExtensionUiStore, writeFormDraft } from "../../stores/extension-ui";
import { useUiStore } from "../../stores/ui";
import { InlineAskCard } from "./InlineAskCard";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;

let activeEl: Element | null = null;
Object.defineProperty(document, "activeElement", {
	configurable: true,
	get: () => activeEl,
});

let container: HTMLDivElement | null = null;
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
	activeEl = null;
	useExtensionUiStore.setState({ pendingRequests: [], formDrafts: {} });
	useUiStore.setState({ askInline: false });
	vi.restoreAllMocks();
});

describe("InlineAskCard", () => {
	it("clears the saved form draft when cancelled with Escape inside the card", async () => {
		const respondExtensionUi = vi.fn(async () => ({ success: true }));
		Object.defineProperty(window, "omp", {
			configurable: true,
			value: {
				ui: { respondExtensionUi },
			},
		});

		useUiStore.setState({ askInline: true });
		useExtensionUiStore.setState({
			pendingRequests: [
				{
					type: "extension_ui_request",
					id: "req-form-1",
					method: "form",
					sections: [
						{
							title: [{ text: "Setup" }],
							blocks: [
								{
									kind: "field",
									field: {
										kind: "text",
										name: "host",
										type: "text",
										multiline: false,
										label: [{ text: "Host" }],
										value: "",
										placeholder: "",
										required: false,
										rows: 1,
									},
								},
							],
						},
					],
				},
			],
		});
		writeFormDraft("req-form-1", { fields: ["example.com"] });
		expect(readFormDraft("req-form-1")).toBeDefined();

		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<InlineAskCard />
				</I18nProvider>,
			);
		});

		const input = container.querySelector("input");
		expect(input).not.toBeNull();
		activeEl = input;

		await act(async () => {
			const escapeEvent = new Event("keydown", { bubbles: true, cancelable: true });
			Object.assign(escapeEvent, { key: "Escape" });
			document.dispatchEvent(escapeEvent);
		});

		expect(respondExtensionUi).toHaveBeenCalledWith({
			type: "extension_ui_response",
			id: "req-form-1",
			cancelled: true,
		});
		expect(readFormDraft("req-form-1")).toBeUndefined();
	});
});
