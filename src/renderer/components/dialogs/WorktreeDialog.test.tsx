import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";
import { WorktreeDialog } from "./WorktreeDialog";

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
let worktreeCreate: Mock<(name: string, options?: unknown) => Promise<RpcResponse>>;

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
	worktreeCreate = vi.fn(async () => ({
		type: "response",
		command: "worktree_create",
		success: true,
		data: { path: "/wt/feat-a", branch: "omp/gui/feat-a", baseCwd: "/work/repo" },
	}));
	(window as unknown as { omp: unknown }).omp = {
		rpc: { worktreeCreate },
	};
	useSessionStore.setState({ status: "ready", cwd: "/work/repo" });
	useUiStore.setState({ worktreeDialog: { baseCwd: "/work/repo" } });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ worktreeDialog: null });
	useSessionStore.getState().reset();
	useTabsStore.getState().reset();
	vi.restoreAllMocks();
});

describe("WorktreeDialog", () => {
	it("guards double-submit and allows retrying openTab after creation even if sidecar disconnects", async () => {
		const openTab = vi
			.spyOn(useTabsStore.getState(), "openTab")
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce("tab-wt");
		await act(async () => {
			root.render(
				<I18nProvider>
					<WorktreeDialog />
				</I18nProvider>,
			);
		});
		await flush();

		const input = document.body.querySelector("input[type='text'], input:not([type='radio'])");
		const form = document.body.querySelector("form");
		await act(async () => reactProps(input).onChange?.({ target: { value: "feat-a" } }));
		await act(async () => {
			reactProps(form).onSubmit?.({ preventDefault: () => {} });
			reactProps(form).onSubmit?.({ preventDefault: () => {} });
		});
		await flush();
		expect(worktreeCreate).toHaveBeenCalledTimes(1);
		expect(openTab).toHaveBeenCalledTimes(1);
		// Dialog remains open because openTab failed on the first try.
		expect(useUiStore.getState().worktreeDialog).not.toBeNull();

		// Even if sidecar disconnects now, retry opening the already-created worktree must remain enabled.
		await act(async () => useSessionStore.setState({ status: "exited" }));
		await flush();
		const submitBtn = document.body.querySelector('button[type="submit"]') as HTMLButtonElement | null;
		expect(submitBtn?.disabled).toBe(false);
		await act(async () => reactProps(form).onSubmit?.({ preventDefault: () => {} }));
		await flush();
		expect(worktreeCreate).toHaveBeenCalledTimes(1);
		expect(openTab).toHaveBeenCalledTimes(2);
		expect(useUiStore.getState().worktreeDialog).toBeNull();
	});
});
