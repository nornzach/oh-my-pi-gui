import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInfo } from "../../../shared/ipc-types";
import type { RpcResponse } from "../../../shared/rpc-types";
import { I18nProvider } from "../../lib/i18n";
import { useModelStore } from "../../stores/model";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { ModelRestoreDialog } from "./ModelRestoreDialog";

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
	id: "s-old",
	path: "/s/old.jsonl",
	cwd: "/work/app",
	title: "Old session",
	firstMessage: "hi",
	created: "2026-12-16T10:00:00.000Z",
	modified: "2026-12-16T12:00:00.000Z",
	messageCount: 2,
	size: 256,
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
	useTabsStore.setState({ activeTabId: "tab-1", tabs: [], bundles: new Map() });
	useSessionStore.setState({ sessionId: "sess-1", status: "ready" });
	useModelStore.setState({
		model: { provider: "openai", id: "gpt-5", name: "GPT-5" },
		availableModels: [{ provider: "openai", id: "gpt-5", name: "GPT-5" }],
	});
	useUiStore.setState({
		modelRestorePrompt: {
			session: SESSION,
			missingModel: "anthropic/claude-old",
			originTabId: "tab-1",
			originSessionId: "sess-1",
		},
	});
	useToastStore.setState({ toasts: [] });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useUiStore.setState({ modelRestorePrompt: null });
	useSessionStore.getState().reset();
	useTabsStore.getState().reset();
	useToastStore.setState({ toasts: [] });
});

describe("ModelRestoreDialog", () => {
	it("guards synchronous double-click on Open with current model", async () => {
		const deferred = Promise.withResolvers<RpcResponse>();
		const switchSession = vi.fn(() => deferred.promise);
		(window as unknown as { omp: unknown }).omp = {
			rpc: { switchSession },
			tabs: { getSessionOwner: vi.fn(async () => null) },
		};
		await act(async () => {
			root.render(
				<I18nProvider>
					<ModelRestoreDialog />
				</I18nProvider>,
			);
		});
		await flush();

		const openBtn = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("GPT-5"));
		expect(openBtn).toBeTruthy();
		await act(async () => {
			reactProps(openBtn ?? null).onClick?.();
			reactProps(openBtn ?? null).onClick?.();
		});
		await flush();
		expect(switchSession).toHaveBeenCalledTimes(1);
		await act(async () => {
			deferred.resolve({ type: "response", command: "switch_session", success: false, error: "busy" });
			await Promise.resolve();
		});
		await flush();
	});
});
