import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useSidebarPrefs } from "../../stores/sidebar-prefs";
import { useToastStore } from "../../stores/toast";
import { WorkspaceDialog } from "./WorkspaceDialog";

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
let setProject: Mock<(cwd: string) => Promise<boolean>>;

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
	setProject = vi.fn(async () => true);
	(window as unknown as { omp: unknown }).omp = {
		events: { onSessionsChanged: vi.fn(() => () => {}) },
		sessions: { list: vi.fn(async () => []) },
		sidecar: { setProject, selectProject: vi.fn(async () => false) },
		rpc: {
			getWorkspacePresets: vi.fn(async () => ({
				success: true,
				command: "get_workspace_presets",
				data: { names: [] },
			})),
		},
	};
	useSessionStore.setState({ cwd: "/work/a", isStreaming: false, isCompacting: false });
	useSidebarPrefs.setState({ registeredWorkspaces: ["/work/a", "/work/b"], groupAliases: {}, workspaceLastUsed: {} });
	useToastStore.setState({ toasts: [] });
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	useSessionStore.getState().reset();
	useToastStore.setState({ toasts: [] });
});

describe("WorkspaceDialog", () => {
	it("blocks double-click on workspace switch and ignores late completion after close", async () => {
		const deferred = Promise.withResolvers<boolean>();
		setProject.mockReturnValue(deferred.promise);
		const onClose = vi.fn();
		await act(async () => {
			root.render(
				<I18nProvider>
					<WorkspaceDialog open onClose={onClose} />
				</I18nProvider>,
			);
		});
		await flush();

		const rowB = [...document.body.querySelectorAll("button")].find(b => b.textContent?.includes("/work/b"));
		expect(rowB).toBeTruthy();
		await act(async () => {
			reactProps(rowB ?? null).onClick?.();
			reactProps(rowB ?? null).onClick?.();
		});
		expect(setProject).toHaveBeenCalledTimes(1);

		// Close externally before setProject resolves; late resolution must not call onClose again.
		await act(async () => {
			root.render(
				<I18nProvider>
					<WorkspaceDialog open={false} onClose={onClose} />
				</I18nProvider>,
			);
		});
		await act(async () => {
			deferred.resolve(true);
			await Promise.resolve();
		});
		expect(onClose).not.toHaveBeenCalled();
	});
});
