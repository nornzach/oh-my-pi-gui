import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useCustomThemesStore } from "../../stores/custom-themes";
import { useUiStore } from "../../stores/ui";
import { ThemePickerDialog } from "./ThemePickerDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
(HTMLElement.prototype as { focus?: () => void }).focus = () => {};
(HTMLElement.prototype as { scrollIntoView?: () => void }).scrollIntoView = () => {};

let container: HTMLElement;
let root: Root;
let openFolder: Mock<() => Promise<{ ok: boolean; error?: string }>>;

function reactProps(el: Element | null): Record<string, ((event?: object) => unknown) | undefined> {
	const rec = el as unknown as Record<string, unknown>;
	const key = Object.getOwnPropertyNames(rec).find(k => k.startsWith("__reactProps$"));
	return (key ? rec[key] : {}) as Record<string, ((event?: object) => unknown) | undefined>;
}

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

beforeEach(() => {
	openFolder = vi.fn(async () => ({ ok: true }));
	(window as unknown as { omp: unknown }).omp = {
		prefs: { get: vi.fn(async () => "dark"), set: vi.fn(async () => {}) },
		themes: { openFolder },
	};
	useUiStore.setState({ themePickerOpen: true });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ themePickerOpen: false });
	useCustomThemesStore.getState().reset();
});

describe("ThemePickerDialog", () => {
	it("never sets active index to -1 on ArrowDown with empty results and deduplicates Open folder clicks", async () => {
		const deferred = Promise.withResolvers<{ ok: boolean }>();
		openFolder.mockReturnValueOnce(deferred.promise);
		await act(async () => {
			root.render(
				<I18nProvider>
					<ThemePickerDialog />
				</I18nProvider>,
			);
		});
		await flush();

		const input = document.body.querySelector("input");
		const keyRoot = input?.closest("div")?.parentElement ?? null;
		await act(async () => reactProps(input).onChange?.({ target: { value: "zzzz-no-theme" } }));
		await act(async () => reactProps(keyRoot).onKeyDown?.({ key: "ArrowDown", preventDefault: () => {} }));
		// Clearing search should highlight index 0 cleanly.
		await act(async () => reactProps(input).onChange?.({ target: { value: "" } }));
		const firstRow = document.body.querySelector('button[data-index="0"]');
		expect(firstRow?.className).toContain("omp-selected-bg");

		const openBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("Open folder"));
		await act(async () => {
			reactProps(openBtn ?? null).onClick?.();
			reactProps(openBtn ?? null).onClick?.();
		});
		expect(openFolder).toHaveBeenCalledTimes(1);
		await act(async () => {
			deferred.resolve({ ok: true });
			await Promise.resolve();
		});
	});
});
