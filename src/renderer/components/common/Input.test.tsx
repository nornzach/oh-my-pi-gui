import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Input } from "./Input";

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

let container: HTMLElement | null = null;
let root: Root | null = null;

function reactProps(element: Element): Record<string, (...args: unknown[]) => void> {
	const key = Object.getOwnPropertyNames(element).find(name => name.startsWith("__reactProps$"));
	return key
		? ((element as unknown as Record<string, unknown>)[key] as Record<string, (...args: unknown[]) => void>)
		: {};
}

afterEach(async () => {
	if (root) {
		await act(async () => root?.unmount());
		root = null;
	}
	container?.remove();
	container = null;
});

describe("Input CJK IME Enter guard (UX-B05)", () => {
	it("calls preventDefault and suppresses consumer onKeyDown on IME-composing Enter", async () => {
		const onKeyDown = vi.fn();
		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as globalThis.Element);
		await act(async () => {
			root?.render(
				<form>
					<Input aria-label="Name" onKeyDown={onKeyDown} />
				</form>,
			);
		});

		const input = container.querySelector("input");
		expect(input).not.toBeNull();

		const composingPrevent = vi.fn();
		await act(async () => {
			reactProps(input!).onKeyDown?.({
				key: "Enter",
				nativeEvent: { isComposing: true },
				preventDefault: composingPrevent,
			});
		});
		expect(composingPrevent).toHaveBeenCalledTimes(1);
		expect(onKeyDown).not.toHaveBeenCalled();

		const legacyImePrevent = vi.fn();
		await act(async () => {
			reactProps(input!).onKeyDown?.({
				key: "Enter",
				keyCode: 229,
				nativeEvent: { isComposing: false },
				preventDefault: legacyImePrevent,
			});
		});
		expect(legacyImePrevent).toHaveBeenCalledTimes(1);
		expect(onKeyDown).not.toHaveBeenCalled();

		// Plain non-IME Enter still delegates to onKeyDown without calling preventDefault.
		const plainPrevent = vi.fn();
		await act(async () => {
			reactProps(input!).onKeyDown?.({
				key: "Enter",
				keyCode: 13,
				nativeEvent: { isComposing: false },
				preventDefault: plainPrevent,
			});
		});
		expect(plainPrevent).not.toHaveBeenCalled();
		expect(onKeyDown).toHaveBeenCalledTimes(1);
	});
});
