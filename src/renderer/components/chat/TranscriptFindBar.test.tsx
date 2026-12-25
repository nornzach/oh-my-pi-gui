import { parseHTML } from "linkedom";
import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { TranscriptFindBar } from "./TranscriptFindBar";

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

function reactProps(node: Element | null): Record<string, ((...args: unknown[]) => unknown) | undefined> {
	if (!node) return {};
	const key = Object.keys(node).find(candidate => candidate.startsWith("__reactProps$"));
	return key ? (node as unknown as Record<string, Record<string, (...args: unknown[]) => unknown>>)[key] : {};
}

describe("TranscriptFindBar", () => {
	let container: HTMLElement | null = null;
	let root: Root | null = null;

	afterEach(async () => {
		if (root) {
			await act(async () => root?.unmount());
			root = null;
		}
		container?.remove();
		container = null;
	});

	it("closes and consumes Escape even when focus is on Next/Previous buttons instead of the input", async () => {
		const onClose = vi.fn();
		const onStep = vi.fn();
		const inputRef = createRef<HTMLInputElement>();

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<TranscriptFindBar
						current={0}
						inputRef={inputRef}
						onClose={onClose}
						onQueryChange={() => {}}
						onStep={onStep}
						query="hello"
						total={3}
					/>
				</I18nProvider>,
			);
		});

		const bar = container.querySelector('[role="search"]');
		expect(bar).not.toBeNull();
		const preventDefault = vi.fn();
		const stopPropagation = vi.fn();

		// Escape bubbled from a button inside role="search" must close and consume Escape.
		await act(async () => {
			reactProps(bar).onKeyDown?.({
				key: "Escape",
				isComposing: false,
				preventDefault,
				stopPropagation,
			});
		});

		expect(onClose).toHaveBeenCalledTimes(1);
		expect(preventDefault).toHaveBeenCalledTimes(1);
		expect(stopPropagation).toHaveBeenCalledTimes(1);

		// IME Enter must not step matches.
		const input = container.querySelector("input");
		await act(async () => {
			reactProps(input).onKeyDown?.({
				key: "Enter",
				isComposing: true,
				preventDefault: vi.fn(),
			});
		});
		expect(onStep).not.toHaveBeenCalled();

		// Plain Enter steps forward; Shift+Enter steps backward.
		await act(async () => {
			reactProps(input).onKeyDown?.({
				key: "Enter",
				shiftKey: false,
				isComposing: false,
				preventDefault: vi.fn(),
			});
			reactProps(input).onKeyDown?.({
				key: "Enter",
				shiftKey: true,
				isComposing: false,
				preventDefault: vi.fn(),
			});
		});
		expect(onStep).toHaveBeenNthCalledWith(1, 1);
		expect(onStep).toHaveBeenNthCalledWith(2, -1);
	});
});
