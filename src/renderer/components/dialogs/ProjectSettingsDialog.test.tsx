import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useSidebarPrefs } from "../../stores/sidebar-prefs";
import { useToastStore } from "../../stores/toast";
import { ProjectSettingsDialog } from "./ProjectSettingsDialog";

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

let container: HTMLElement;
let root: Root;
let prefsGet: Mock;
let updateLaunchProfile: Mock;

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
	prefsGet = vi.fn(async () => ({
		"/work/a": { appendSystemPrompt: "prompt A" },
		"/work/b": { appendSystemPrompt: "prompt B" },
	}));
	updateLaunchProfile = vi.fn(async (_cwd: string, patch: { appendSystemPrompt?: string }) => patch);
	(window as unknown as { omp: unknown }).omp = {
		prefs: { get: prefsGet, set: vi.fn(async () => {}), updateLaunchProfile },
		system: { openPath: vi.fn(async () => ({ ok: true })) },
	};
	useToastStore.setState({ toasts: [] });
	useSidebarPrefs.setState({ groupAliases: {} });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useToastStore.setState({ toasts: [] });
	vi.unstubAllGlobals();
});

describe("ProjectSettingsDialog", () => {
	it("resets form fields when cwd/name props change and toasts when copying path fails", async () => {
		vi.stubGlobal("navigator", {
			clipboard: { writeText: vi.fn(async () => Promise.reject(new Error("denied"))) },
		});
		const onClose = vi.fn();
		await act(async () => {
			root.render(
				<I18nProvider>
					<ProjectSettingsDialog cwd="/work/a" name="Project A" onClose={onClose} />
				</I18nProvider>,
			);
		});
		await flush();
		expect((document.body.querySelector("input") as HTMLInputElement).value).toBe("Project A");
		expect((document.body.querySelector("textarea") as HTMLTextAreaElement).value).toBe("prompt A");

		const copyBtn = document.body.querySelector('button[aria-label="Copy path"]');
		await act(async () => reactProps(copyBtn).onClick?.());
		await flush();
		expect(useToastStore.getState().toasts.some(t => t.variant === "error")).toBe(true);

		// Re-render for a different project: display name and instructions must reset cleanly.
		await act(async () => {
			root.render(
				<I18nProvider>
					<ProjectSettingsDialog cwd="/work/b" name="Project B" onClose={onClose} />
				</I18nProvider>,
			);
		});
		await flush();
		expect((document.body.querySelector("input") as HTMLInputElement).value).toBe("Project B");
		expect((document.body.querySelector("textarea") as HTMLTextAreaElement).value).toBe("prompt B");
	});
});
