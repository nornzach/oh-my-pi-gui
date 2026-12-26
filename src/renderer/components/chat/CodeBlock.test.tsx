import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadHljs } from "../../lib/highlight";
import { I18nProvider } from "../../lib/i18n";
import { CodeBlock, clearCodeHighlightCache, highlightPatternInHtml } from "./CodeBlock";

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

describe("highlightPatternInHtml", () => {
	it("never mutates HTML tag names or class attributes when pattern matches markup tokens", () => {
		const hljs = '<span class="hljs-keyword">const</span> <span class="hljs-title">spanClass</span> = 1;';
		const out = highlightPatternInHtml(hljs, "span");
		expect(out).toBe(
			'<span class="hljs-keyword">const</span> <span class="hljs-title"><mark class="omp-hl">span</mark>Class</span> = 1;',
		);

		const classOut = highlightPatternInHtml(hljs, "class");
		expect(classOut).toBe(
			'<span class="hljs-keyword">const</span> <span class="hljs-title">span<mark class="omp-hl">Class</mark></span> = 1;',
		);

		const hljsOut = highlightPatternInHtml(hljs, "hljs");
		expect(hljsOut).toBe(hljs);
	});

	it("matches decoded entities without corrupting &lt; / &amp; / &quot;", () => {
		const escaped = "if (a &lt; b &amp;&amp; c === &quot;lt&quot;)";
		expect(highlightPatternInHtml(escaped, "lt")).toBe(
			'if (a &lt; b &amp;&amp; c === &quot;<mark class="omp-hl">lt</mark>&quot;)',
		);
		expect(highlightPatternInHtml(escaped, "a < b")).toBe(
			'if (<mark class="omp-hl">a &lt; b</mark> &amp;&amp; c === &quot;lt&quot;)',
		);
		expect(highlightPatternInHtml(escaped, "&&")).toBe(
			'if (a &lt; b <mark class="omp-hl">&amp;&amp;</mark> c === &quot;lt&quot;)',
		);
	});

	it("preserves out-of-range numeric entities instead of throwing RangeError", () => {
		const malformed = "bad &#x110000; and &#99999999; with &#x41; ok";
		expect(() => highlightPatternInHtml(malformed, "ok")).not.toThrow();
		expect(highlightPatternInHtml(malformed, "ok")).toBe(
			'bad &amp;#x110000; and &amp;#99999999; with A <mark class="omp-hl">ok</mark>',
		);
		expect(() => highlightPatternInHtml("&#xFFFFFFFFFFFFFFFF; match", "match")).not.toThrow();
	});
});

describe("CodeBlock copy timer lifecycle", () => {
	let container: HTMLElement | null = null;
	let root: Root | null = null;

	afterEach(async () => {
		vi.useRealTimers();
		if (root) {
			await act(async () => root?.unmount());
			root = null;
		}
		container?.remove();
		container = null;
		vi.restoreAllMocks();
	});

	it("resets the copied indicator timeout on rapid clicks and clears it on unmount", async () => {
		vi.useFakeTimers();
		const writeText = vi.fn(async () => {});
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: { clipboard: { writeText } },
		});

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<CodeBlock code="const x = 1;" language="ts" highlight={false} />
				</I18nProvider>,
			);
		});

		const copyBtn = container.querySelector('button[title="Copy code"]') as HTMLButtonElement | null;
		expect(copyBtn).not.toBeNull();

		await act(async () => {
			copyBtn?.click();
			await Promise.resolve();
		});
		expect(copyBtn?.textContent).toContain("Copied");

		// Advance 1000ms and click again: the first 1400ms timer must be cleared so
		// "Copied" stays visible 500ms later (total 1500ms after click 1, 500ms after click 2).
		await act(async () => {
			vi.advanceTimersByTime(1000);
		});
		await act(async () => {
			copyBtn?.click();
			await Promise.resolve();
		});
		await act(async () => {
			vi.advanceTimersByTime(500);
		});
		expect(copyBtn?.textContent).toContain("Copied");

		// Unmounting before the second timer expires must clean it up cleanly.
		await act(async () => {
			root?.unmount();
			root = null;
		});
		expect(() => vi.advanceTimersByTime(2000)).not.toThrow();
	});

	it("skips highlightAuto on unlabeled/unknown fences and caches known-language highlights", async () => {
		clearCodeHighlightCache();
		const hljs = await loadHljs();
		const highlightSpy = vi.spyOn(hljs, "highlight");
		const autoSpy = vi.spyOn(hljs, "highlightAuto");

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<CodeBlock code="2026-12-26 INFO server started <ok>" />
					<CodeBlock code="key = 'value'" language="unknown-custom-dsl" />
				</I18nProvider>,
			);
		});
		expect(autoSpy).not.toHaveBeenCalled();
		expect(highlightSpy).not.toHaveBeenCalled();
		expect(container.textContent).toContain("2026-12-26 INFO server started <ok>");

		await act(async () => {
			root?.render(
				<I18nProvider>
					<CodeBlock code="const cached = 42;" language="ts" />
				</I18nProvider>,
			);
		});
		expect(highlightSpy).toHaveBeenCalledTimes(1);

		// Remounting the same code + language hits the LRU cache without re-tokenizing.
		await act(async () => {
			root?.render(
				<I18nProvider>
					<div key="remount">
						<CodeBlock code="const cached = 42;" language="ts" />
					</div>
				</I18nProvider>,
			);
		});
		expect(highlightSpy).toHaveBeenCalledTimes(1);
	});
});
