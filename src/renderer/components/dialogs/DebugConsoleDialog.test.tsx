import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcDebugParams, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useUiStore } from "../../stores/ui";
import { DebugConsoleDialog } from "./DebugConsoleDialog";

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
let debugRpc: Mock<(params: RpcDebugParams) => Promise<RpcResponse>>;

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
				<DebugConsoleDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	useSessionStore.setState({ status: "ready" });
	useUiStore.setState({ debugOpen: true });
	debugRpc = vi.fn(
		async (): Promise<RpcResponse> => ({
			type: "response",
			command: "debug",
			success: true,
			data: { details: { sessions: [] } },
		}),
	);
	(window as unknown as { omp: unknown }).omp = { rpc: { debug: debugRpc } };
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ debugOpen: false });
	useSessionStore.getState().reset();
});

describe("DebugConsoleDialog", () => {
	it("ignores stale session responses after close/reopen and blocks concurrent preset clicks", async () => {
		const staleSessions = Promise.withResolvers<RpcResponse>();
		debugRpc.mockReturnValueOnce(staleSessions.promise).mockResolvedValueOnce({
			type: "response",
			command: "debug",
			success: true,
			data: {
				details: {
					sessions: [{ id: "fresh-1", adapter: "lldb-dap", status: "stopped", needsConfigurationDone: false }],
				},
			},
		});

		await mount();
		await act(async () => useUiStore.setState({ debugOpen: false }));
		await act(async () => useUiStore.setState({ debugOpen: true }));
		await flush();
		expect(document.body.textContent).toContain("fresh-1");

		await act(async () => {
			staleSessions.resolve({
				type: "response",
				command: "debug",
				success: true,
				data: {
					details: {
						sessions: [{ id: "stale-0", adapter: "node", status: "running", needsConfigurationDone: false }],
					},
				},
			});
		});
		await flush();
		expect(document.body.textContent).toContain("fresh-1");
		expect(document.body.textContent).not.toContain("stale-0");

		// Open Advanced section and verify preset buttons disable while an action is pending.
		const advBtn = [...document.querySelectorAll("button")].find(btn =>
			btn.textContent?.includes(translate("debug.advanced")),
		);
		expect(advBtn).toBeDefined();
		await act(async () => advBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));

		const pendingAction = Promise.withResolvers<RpcResponse>();
		debugRpc.mockReturnValueOnce(pendingAction.promise);
		const threadsButtons = [...document.querySelectorAll("button")].filter(
			btn => btn.textContent?.trim() === "Threads",
		);
		const presetThreads = threadsButtons.at(-1) as unknown as HTMLButtonElement | undefined;
		expect(presetThreads).toBeDefined();
		const callsBefore = debugRpc.mock.calls.length;
		await act(async () => {
			presetThreads?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			presetThreads?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		expect(debugRpc.mock.calls.length).toBe(callsBefore + 1);
		expect(presetThreads?.disabled).toBe(true);

		await act(async () => {
			pendingAction.resolve({
				type: "response",
				command: "debug",
				success: true,
				data: { details: { threads: [] } },
			});
		});
		await flush();
	});
});
