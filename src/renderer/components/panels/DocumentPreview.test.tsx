import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { DocumentPreview } from "./DocumentPreview";

vi.mock("dompurify", () => ({
	default: {
		sanitize: (html: string) => html,
	},
}));

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
});

describe("DocumentPreview", () => {
	it("injects the sandbox CSP even when sanitized HTML lacks a <head> tag", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<DocumentPreview pages={[{ html: "<p>Fragment only</p>" }]} title="Report" />
			</I18nProvider>,
		);
		expect(html).toContain("Content-Security-Policy");
		expect(html).toContain("Fragment only");
	});

	it("clamps the active page selection when the page count shrinks", async () => {
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);
		await act(async () => {
			root?.render(
				<I18nProvider>
					<DocumentPreview
						pages={[
							{ label: "Sheet 1", html: "<head></head><body>One</body>" },
							{ label: "Sheet 2", html: "<head></head><body>Two</body>" },
							{ label: "Sheet 3", html: "<head></head><body>Three</body>" },
						]}
						title="Book"
					/>
				</I18nProvider>,
			);
		});
		const buttons = Array.from(container.querySelectorAll("button"));
		await act(async () => {
			buttons[2]?.click();
		});
		expect(buttons[2]?.getAttribute("aria-pressed")).toBe("true");

		// Shrink to 2 pages -> active index clamps back to 0 so button 0 is aria-pressed.
		await act(async () => {
			root?.render(
				<I18nProvider>
					<DocumentPreview
						pages={[
							{ label: "Sheet 1", html: "<head></head><body>One</body>" },
							{ label: "Sheet 2", html: "<head></head><body>Two</body>" },
						]}
						title="Book"
					/>
				</I18nProvider>,
			);
		});
		const shrunkButtons = Array.from(container.querySelectorAll("button"));
		expect(shrunkButtons[0]?.getAttribute("aria-pressed")).toBe("true");
		expect(shrunkButtons[1]?.getAttribute("aria-pressed")).toBe("false");
	});
});
