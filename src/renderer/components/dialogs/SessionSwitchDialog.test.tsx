import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../../../shared/ipc-types";
import { I18nProvider } from "../../lib/i18n";
import { useTabsStore } from "../../stores/tabs";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { SessionSwitchDialog } from "./SessionSwitchDialog";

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

const SESSION: SessionInfo = {
	id: "s-target",
	path: "/s/target.jsonl",
	cwd: "/work/app",
	title: "Target session",
	firstMessage: "hi",
	created: "2026-12-16T10:00:00.000Z",
	modified: "2026-12-16T12:00:00.000Z",
	messageCount: 3,
	size: 512,
	status: "complete",
};

let container: HTMLElement;
let root: Root;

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
	(window as unknown as { omp: unknown }).omp = {
		sessions: { openInNewWindow: vi.fn(async () => Promise.reject(new Error("window failed"))) },
	};
	useUiStore.setState({ sessionSwitchPrompt: SESSION });
	useToastStore.setState({ toasts: [] });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ sessionSwitchPrompt: null });
	useTabsStore.getState().reset();
	useToastStore.setState({ toasts: [] });
	vi.restoreAllMocks();
});

describe("SessionSwitchDialog", () => {
	it("blocks double-submit and Escape dismissal while openInNewTab is in flight, and toasts rejections", async () => {
		const deferred = Promise.withResolvers<string | null>();
		const openTab = vi.spyOn(useTabsStore.getState(), "openTab").mockReturnValue(deferred.promise);
		await act(async () => {
			root.render(
				<I18nProvider>
					<SessionSwitchDialog />
				</I18nProvider>,
			);
		});
		await flush();

		const newTabBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("new tab"));
		await act(async () => {
			reactProps(newTabBtn ?? null).onClick?.();
			reactProps(newTabBtn ?? null).onClick?.();
		});
		expect(openTab).toHaveBeenCalledTimes(1);

		// Escape must not dismiss while busy.
		const esc = new Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(esc, { key: "Escape" });
		await act(async () => {
			document.dispatchEvent(esc);
		});
		expect(useUiStore.getState().sessionSwitchPrompt).toBe(SESSION);

		await act(async () => {
			deferred.reject(new Error("tab boom"));
			await Promise.resolve();
		});
		await flush();
		expect(useToastStore.getState().toasts.some(t => t.variant === "error" && t.message?.includes("tab boom"))).toBe(
			true,
		);
		expect(useUiStore.getState().sessionSwitchPrompt).toBe(SESSION);
	});
});
