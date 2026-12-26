/**
 * Contracts for web addresses in captured terminal output: a dev server's
 * "Local: http://localhost:5173/" must be a link the user can open or copy,
 * whether the output is plain or colored, and long plain output stays bounded
 * at 20k chars until the user clicks to expand it.
 */
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AnsiText, OutputText } from "./ansi";
import { I18nProvider } from "./i18n";

function render(text: string, Component: typeof AnsiText = AnsiText): string {
	return renderToStaticMarkup(
		<I18nProvider>
			<Component text={text} />
		</I18nProvider>,
	);
}

function anchors(html: string): Array<{ href: string; text: string }> {
	return [...html.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(match => ({
		href: match[1] ?? "",
		text: match[2] ?? "",
	}));
}

function visibleText(html: string): string {
	return html.replace(/<[^>]+>/g, "");
}

describe("AnsiText web addresses", () => {
	it("links a bare address in plain output and keeps the surrounding text", () => {
		const html = render("  ➜  Local:   http://localhost:5173/\n  ➜  press h for help");
		expect(anchors(html)).toEqual([{ href: "http://localhost:5173/", text: "http://localhost:5173/" }]);
		expect(visibleText(html)).toBe("  ➜  Local:   http://localhost:5173/\n  ➜  press h for help");
	});

	it("links an address inside colored output", () => {
		const html = render("\x1b[36mready\x1b[0m at \x1b[1mhttps://example.com/app\x1b[0m.");
		expect(anchors(html)).toEqual([{ href: "https://example.com/app", text: "https://example.com/app" }]);
		expect(visibleText(html)).toBe("ready at https://example.com/app.");
	});
});

describe("OutputText", () => {
	it("tail-caps long plain output at 20k chars with links intact and expands on click", async () => {
		const output = `HEAD_MARKER\n${"build line\n".repeat(2_500)}  Local:   http://localhost:5173/\n`;
		const html = render(output, OutputText);
		expect(anchors(html)).toEqual([{ href: "http://localhost:5173/", text: "http://localhost:5173/" }]);
		expect(html).toContain("earlier characters omitted");
		expect(html).toContain("Show full output");
		expect(html).not.toContain("HEAD_MARKER");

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
		const host = document.createElement("div");
		document.body.appendChild(host);
		const root = createRoot(host);
		try {
			await act(async () => {
				root.render(
					<I18nProvider>
						<OutputText text={output} />
					</I18nProvider>,
				);
			});
			expect(host.textContent).not.toContain("HEAD_MARKER");
			const expandBtn = host.querySelector<HTMLButtonElement>("button");
			expect(expandBtn?.textContent).toBe("Show full output");
			await act(async () => {
				expandBtn?.click();
			});
			expect(host.textContent).toBe(output);
		} finally {
			await act(async () => root.unmount());
			host.remove();
		}
	});
});
