import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";
import { ActiveToolsDialog } from "./ActiveToolsDialog";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
if (typeof proto.focus !== "function") proto.focus = () => {};

let container: HTMLElement | null = null;
let root: Root | null = null;
let getActiveTools: Mock<() => Promise<RpcResponse>>;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as unknown as Node);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root?.render(
			<I18nProvider>
				<ActiveToolsDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	useSessionStore.setState({ status: "ready" });
	useUiStore.setState({ activeToolsOpen: true });
	getActiveTools = vi.fn(async () => ({
		type: "response",
		command: "get_active_tools",
		success: true,
		data: { tools: [] },
	}));
	(window as unknown as { omp: { rpc: { getActiveTools: typeof getActiveTools } } }).omp = {
		rpc: { getActiveTools },
	};
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ activeToolsOpen: false });
	useSessionStore.getState().reset();
});

describe("ActiveToolsDialog", () => {
	it("ignores stale responses from an earlier open and handles missing tools array safely", async () => {
		const stale = Promise.withResolvers<RpcResponse>();
		getActiveTools.mockReturnValueOnce(stale.promise).mockResolvedValueOnce({
			type: "response",
			command: "get_active_tools",
			success: true,
			data: { tools: [{ name: "fresh_read", description: "Fresh", source: "builtin" }] },
		});

		await mount();
		await act(async () => useUiStore.setState({ activeToolsOpen: false }));
		await act(async () => useUiStore.setState({ activeToolsOpen: true }));
		await flush();
		expect(document.body.textContent).toContain("fresh_read");

		await act(async () => {
			stale.resolve({
				type: "response",
				command: "get_active_tools",
				success: true,
				data: { tools: [{ name: "stale_bash", description: "Stale", source: "builtin" }] },
			});
		});
		await flush();
		expect(document.body.textContent).toContain("fresh_read");
		expect(document.body.textContent).not.toContain("stale_bash");

		// Malformed response with undefined data must not throw.
		getActiveTools.mockResolvedValueOnce({
			type: "response",
			command: "get_active_tools",
			success: true,
			data: undefined,
		});
		await act(async () => useUiStore.setState({ activeToolsOpen: false }));
		await act(async () => useUiStore.setState({ activeToolsOpen: true }));
		await flush();
		expect(document.body.textContent).not.toContain("fresh_read");
	});
});
