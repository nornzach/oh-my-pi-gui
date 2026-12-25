import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { QuickLauncherView } from "./QuickLauncherView";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({
		matches: false,
		addEventListener: () => {},
		removeEventListener: () => {},
	}),
});

const submit = vi.fn(() => Promise.resolve());
const toggle = vi.fn(() => Promise.resolve());
Object.assign(window, {
	omp: {
		quickLauncher: { submit, toggle },
		prefs: { get: vi.fn(async () => undefined), set: vi.fn(async () => {}) },
		themes: { list: vi.fn(async () => []), onChanged: vi.fn(() => () => {}) },
	},
});

let container: HTMLElement;
let root: Root;

async function mount(): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as globalThis.Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<QuickLauncherView />
			</I18nProvider>,
		);
	});
}

function setInputValue(textarea: HTMLTextAreaElement, value: string): void {
	textarea.value = value;
	const propsKey = Object.getOwnPropertyNames(textarea).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (textarea as unknown as Record<string, Record<string, unknown>>)[propsKey] : undefined;
	(props?.onChange as ((event: { target: HTMLTextAreaElement }) => void) | undefined)?.({ target: textarea });
}

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	submit.mockReset();
	submit.mockResolvedValue(undefined);
	toggle.mockReset();
	toggle.mockResolvedValue(undefined);
});

describe("QuickLauncherView", () => {
	it("guards against double submits while in flight and restores prompt on failure", async () => {
		const deferred = Promise.withResolvers<void>();
		submit.mockImplementationOnce(() => deferred.promise);
		await mount();

		const textarea = container.querySelector("textarea") as unknown as HTMLTextAreaElement;
		await act(async () => setInputValue(textarea, "ship the fix"));
		const sendButton = [...container.querySelectorAll("button")].find(button =>
			button.textContent?.includes("Send"),
		) as unknown as HTMLButtonElement;

		await act(async () => {
			sendButton.click();
			sendButton.click();
		});
		expect(submit).toHaveBeenCalledTimes(1);
		expect(submit).toHaveBeenCalledWith({ prompt: "ship the fix", autoSend: true });
		expect(textarea.value).toBe("");

		await act(async () => {
			deferred.reject(new Error("IPC unavailable"));
			await deferred.promise.catch(() => {});
		});
		expect(textarea.value).toBe("ship the fix");
	});

	it("ignores IME Enter and dismisses cleanly on Escape", async () => {
		await mount();
		const textarea = container.querySelector("textarea") as unknown as HTMLTextAreaElement;
		await act(async () => setInputValue(textarea, "你好"));

		const reactProps = (element: HTMLTextAreaElement) => {
			const propsKey = Object.getOwnPropertyNames(element).find(key => key.startsWith("__reactProps$"));
			return propsKey ? (element as unknown as Record<string, Record<string, unknown>>)[propsKey] : undefined;
		};

		await act(async () => {
			const onKeyDown = reactProps(textarea)?.onKeyDown as ((event: unknown) => void) | undefined;
			onKeyDown?.({
				key: "Enter",
				isComposing: true,
				nativeEvent: { isComposing: true },
				shiftKey: false,
				metaKey: false,
				ctrlKey: false,
				preventDefault: vi.fn(),
			});
		});
		expect(submit).not.toHaveBeenCalled();

		const preventDefault = vi.fn();
		await act(async () => {
			const onKeyDown = reactProps(textarea)?.onKeyDown as ((event: unknown) => void) | undefined;
			onKeyDown?.({
				key: "Escape",
				isComposing: false,
				nativeEvent: { isComposing: false },
				preventDefault,
			});
		});
		expect(preventDefault).toHaveBeenCalledOnce();
		expect(toggle).toHaveBeenCalledOnce();
		expect(textarea.value).toBe("");
	});
});
