import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcCollabState, RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider, translate } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { CollabDialog } from "./CollabDialog";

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
let rpc: Record<string, Mock>;
let openExternal: Mock<(url: string) => Promise<void>>;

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
				<CollabDialog />
			</I18nProvider>,
		);
	});
	await flush();
}

beforeEach(() => {
	useSessionStore.setState({ status: "ready" });
	useUiStore.setState({ collabOpen: true, collabJoinLink: null });
	useToastStore.setState({ toasts: [] });
	openExternal = vi.fn(async () => {});
	rpc = {
		getCollabState: vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "get_collab_state",
				success: true,
				data: { role: null, readOnly: false, participants: [] } satisfies RpcCollabState,
			}),
		),
		collabStart: vi.fn(
			async (): Promise<RpcResponse> => ({
				type: "response",
				command: "collab_start",
				success: true,
				data: {
					role: "host",
					readOnly: false,
					participants: [],
					webLink: "https://relay.example.com/room",
					webViewLink: "javascript:alert(1)",
				} satisfies RpcCollabState,
			}),
		),
		collabJoin: vi.fn(async () => ({ type: "response", command: "collab_join", success: true, data: {} })),
		collabLeave: vi.fn(async () => ({ type: "response", command: "collab_leave", success: true, data: {} })),
	};
	(window as unknown as { omp: unknown }).omp = {
		rpc,
		system: { openExternal },
	};
});

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	container = null;
	root = null;
	document.body.innerHTML = "";
	useUiStore.setState({ collabOpen: false });
	useSessionStore.getState().reset();
	useToastStore.setState({ toasts: [] });
});

describe("CollabDialog", () => {
	it("does not poll getCollabState when sidecar is disconnected", async () => {
		useSessionStore.setState({ status: "exited" });
		await mount();
		expect(rpc.getCollabState).not.toHaveBeenCalled();
	});

	it("guards same-tick double-click on Start Hosting, blocks unsafe web links, and catches openExternal errors", async () => {
		const pendingHost = Promise.withResolvers<RpcResponse>();
		rpc.collabStart.mockReturnValueOnce(pendingHost.promise);
		await mount();

		const startBtn = [...document.querySelectorAll("button")].find(btn => btn.textContent?.includes("Start hosting"));
		expect(startBtn).toBeDefined();
		await act(async () => {
			startBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
			startBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		expect(rpc.collabStart).toHaveBeenCalledTimes(1);

		await act(async () => {
			pendingHost.resolve({
				type: "response",
				command: "collab_start",
				success: true,
				data: {
					role: "host",
					readOnly: false,
					participants: [],
					webLink: "https://relay.example.com/room",
					webViewLink: "javascript:alert(1)",
				} satisfies RpcCollabState,
			});
		});
		await flush();

		const copyWebViewBtn = document.querySelector(`button[aria-label="${translate("collab.webViewLink")}"]`);
		const externalUnsafeBtn = document.querySelector(
			`button[aria-label="${translate("collab.openWebLink", { label: translate("collab.webViewLink") })}"]`,
		) as unknown as HTMLButtonElement | null;
		expect(copyWebViewBtn).not.toBeNull();
		expect(externalUnsafeBtn?.disabled).toBe(true);

		openExternal.mockRejectedValueOnce(new Error("open failed"));
		const copyWebLinkBtn = document.querySelector(`button[aria-label="${translate("collab.webLink")}"]`);
		const externalSafeBtn = document.querySelector(
			`button[aria-label="${translate("collab.openWebLink", { label: translate("collab.webLink") })}"]`,
		);
		expect(copyWebLinkBtn).not.toBeNull();
		expect(externalSafeBtn).not.toBeNull();
		await act(async () => {
			externalSafeBtn?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});
		await flush();
		expect(openExternal).toHaveBeenCalledWith("https://relay.example.com/room");
		expect(useToastStore.getState().toasts.some(item => item.message?.includes("open failed"))).toBe(true);
	});

	it("displays host model presets read-only for collab guests", async () => {
		useSessionStore.setState({
			status: "ready",
			modelPresets: { names: ["coding", "review"], active: "coding" },
		});
		rpc.getCollabState.mockResolvedValue({
			type: "response",
			command: "get_collab_state",
			success: true,
			data: {
				role: "guest",
				readOnly: true,
				participants: [{ name: "Host", role: "host" }],
			} satisfies RpcCollabState,
		});
		await mount();

		const presetsBlock = document.querySelector("[data-collab-presets]");
		expect(presetsBlock).not.toBeNull();
		expect(presetsBlock?.textContent).toContain(translate("collab.presetsLabel"));
		expect(presetsBlock?.textContent).toContain("coding");
		expect(presetsBlock?.textContent).toContain("review");
		expect(presetsBlock?.querySelector('[data-collab-preset="coding"]')?.getAttribute("data-active")).toBe("true");
		expect(presetsBlock?.querySelector('[data-collab-preset="review"]')?.getAttribute("data-active")).toBeNull();
		expect(presetsBlock?.querySelectorAll("button")).toHaveLength(0);
	});

	it("omits the guest presets section for hosts and when presets are empty", async () => {
		useSessionStore.setState({
			status: "ready",
			modelPresets: { names: ["coding"], active: "coding" },
		});
		rpc.getCollabState.mockResolvedValue({
			type: "response",
			command: "get_collab_state",
			success: true,
			data: {
				role: "host",
				readOnly: false,
				participants: [{ name: "Host", role: "host" }],
			} satisfies RpcCollabState,
		});
		await mount();
		expect(document.querySelector("[data-collab-presets]")).toBeNull();
	});
});
