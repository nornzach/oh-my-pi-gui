import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { ReadRenderer } from "./ReadRenderer";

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

let container: HTMLElement;
let root: Root;

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
});

describe("ReadRenderer help:// internal URIs", () => {
	it("renders help://eval/media with the internal URI badge instead of a local PathLink", async () => {
		await mount(
			<ReadRenderer
				args={{ path: "help://eval/media" }}
				result={{
					content: [{ type: "text", text: "Media prelude reference: media.image, media.speech.speak" }],
					details: { url: "help://eval/media" },
				}}
			/>,
		);

		const header = container.firstElementChild?.firstElementChild;
		expect(header).not.toBeNull();
		expect(header?.textContent).toContain("help://");
		expect(header?.textContent).toContain("eval/media");
		expect(header?.querySelector("button")).toBeNull();
		expect(header?.querySelector('[title="help://eval/media"]')?.textContent).toBe("eval/media");
		expect(container.textContent).toContain("media.speech.speak");
	});

	it("handles dotted help:// topics as internal URIs while local files still render PathLink buttons", async () => {
		await mount(
			<ReadRenderer
				args={{ path: "help://eval/media.image" }}
				result={{ content: [{ type: "text", text: "Image generation helpers" }] }}
			/>,
		);

		const helpHeader = container.firstElementChild?.firstElementChild;
		expect(helpHeader?.textContent).toContain("help://");
		expect(helpHeader?.textContent).toContain("eval/media.image");
		expect(helpHeader?.querySelector("button")).toBeNull();

		await act(async () => root.unmount());
		container.remove();

		await mount(
			<ReadRenderer
				args={{ path: "src/app.ts" }}
				result={{ content: [{ type: "text", text: "export const ok = true;\n" }] }}
			/>,
		);

		const fileHeader = container.firstElementChild?.firstElementChild;
		expect(fileHeader?.querySelector("button")).not.toBeNull();
	});
});
