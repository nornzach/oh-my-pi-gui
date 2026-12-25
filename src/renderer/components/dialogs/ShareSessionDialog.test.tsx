import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { ShareSessionDialog } from "./ShareSessionDialog";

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
let previewShareSession: Mock<() => Promise<RpcResponse>>;
let shareSession: Mock<(snapshotId: string) => Promise<RpcResponse>>;
let openExternal: Mock<(url: string) => Promise<void>>;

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
	previewShareSession = vi.fn(async () => ({
		type: "response",
		command: "preview_share_session",
		success: true,
		data: {
			snapshotId: "snap-1",
			store: "gist",
			serverUrl: "https://gist.github.com",
			redactionEnabled: true,
			truncated: false,
			preview: "hello",
		},
	}));
	shareSession = vi.fn(async () => ({
		type: "response",
		command: "share_session",
		success: true,
		data: { url: "https://gist.github.com/abc", truncated: false },
	}));
	openExternal = vi.fn(async () => {});
	(window as unknown as { omp: unknown }).omp = {
		rpc: { previewShareSession, shareSession },
		system: { openExternal },
	};
	useSessionStore.setState({ status: "ready" });
	useUiStore.setState({ shareSessionOpen: true });
	useToastStore.setState({ toasts: [] });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ shareSessionOpen: false });
	useSessionStore.getState().reset();
	useToastStore.setState({ toasts: [] });
});

async function mountDialog(): Promise<void> {
	await act(async () => {
		root.render(
			<I18nProvider>
				<ShareSessionDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

describe("ShareSessionDialog", () => {
	it("refuses non-http(s) share URLs, handles openExternal rejection, and prevents duplicate uploads", async () => {
		const deferredUpload = Promise.withResolvers<RpcResponse>();
		shareSession.mockReturnValueOnce(deferredUpload.promise);
		await mountDialog();

		const uploadBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("Upload"));
		await act(async () => {
			reactProps(uploadBtn ?? null).onClick?.();
			reactProps(uploadBtn ?? null).onClick?.();
		});
		expect(shareSession).toHaveBeenCalledTimes(1);

		await act(async () => {
			deferredUpload.resolve({
				type: "response",
				command: "share_session",
				success: true,
				data: { url: "javascript:alert(1)", truncated: false },
			});
			await Promise.resolve();
		});
		await flush();
		const openBtn = document.body.querySelector('button[aria-label="Open in browser"]') as HTMLButtonElement | null;
		expect(openBtn?.disabled).toBe(true);
		await act(async () => reactProps(openBtn).onClick?.());
		expect(openExternal).not.toHaveBeenCalled();

		// Valid HTTPS URL whose openExternal rejects surfaces an error toast instead of unhandled rejection.
		shareSession.mockResolvedValueOnce({
			type: "response",
			command: "share_session",
			success: true,
			data: { url: "https://gist.github.com/ok", truncated: false },
		});
		openExternal.mockRejectedValueOnce(new Error("no browser"));
		await act(async () => useUiStore.setState({ shareSessionOpen: false }));
		await act(async () => useUiStore.setState({ shareSessionOpen: true }));
		await flush();
		const uploadBtn2 = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("Upload"));
		await act(async () => reactProps(uploadBtn2 ?? null).onClick?.());
		await flush();
		const openBtn2 = document.body.querySelector('button[aria-label="Open in browser"]') as HTMLButtonElement | null;
		expect(openBtn2?.disabled).toBe(false);
		await act(async () => reactProps(openBtn2).onClick?.());
		await flush();
		expect(openExternal).toHaveBeenCalledWith("https://gist.github.com/ok");
		expect(useToastStore.getState().toasts.some(t => t.variant === "error")).toBe(true);
	});

	it("clears stale preview/result when reopening while sidecar is disconnected", async () => {
		await mountDialog();
		expect(document.body.textContent ?? "").toContain("hello");
		await act(async () => useUiStore.setState({ shareSessionOpen: false }));
		await act(async () => {
			useSessionStore.setState({ status: "exited" });
			useUiStore.setState({ shareSessionOpen: true });
		});
		await flush();
		expect(document.body.textContent ?? "").not.toContain("hello");
		expect(document.body.querySelector('[role="alert"]')).not.toBeNull();
	});
});
