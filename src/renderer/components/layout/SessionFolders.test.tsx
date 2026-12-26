import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useSessionStore } from "../../stores/session";
import { useSessionFolders } from "../../stores/session-folders";
import { useSidebarPrefs } from "../../stores/sidebar-prefs";
import { useTabsStore } from "../../stores/tabs";
import { EmptyFolderView, SessionFolderTree } from "./SessionFolders";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(globalThis as Record<string, unknown>, {
	document,
	window,
	Event,
	HTMLElement,
	Element,
	Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as Record<string, unknown>).requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);

let container: HTMLElement | null = null;
let root: Root | null = null;

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
	document.body.innerHTML = "";
	useSessionFolders.setState({ folders: [], active: "default", views: {}, hidden: [] });
	useSidebarPrefs.getState().reset();
	useTabsStore.getState().reset();
	useSessionStore.getState().reset();
	vi.restoreAllMocks();
});

describe("SessionFolderTree", () => {
	it("toggles the folder actions ContextMenu closed on repeat click of the row trigger button", async () => {
		useSessionFolders.setState({
			folders: [{ id: "f1", name: "Work", parentId: "default", sessions: [] }],
			active: "default",
			views: {},
			hidden: [],
		});

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<SessionFolderTree />
				</I18nProvider>,
			);
		});

		const trigger = container.querySelector('button[aria-haspopup="menu"]') as HTMLButtonElement | null;
		expect(trigger).not.toBeNull();

		await act(async () => {
			trigger?.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
			trigger?.click();
		});
		expect(document.body.querySelector('[role="menu"]')).not.toBeNull();

		// Clicking the trigger button again (pointerdown + click) toggles closed instead of reopening.
		await act(async () => {
			trigger?.dispatchEvent(new Event("pointerdown", { bubbles: true, cancelable: true }));
			trigger?.click();
		});
		expect(document.body.querySelector('[role="menu"]')).toBeNull();
	});
});

describe("EmptyFolderView", () => {
	it("opens a new session in the most recent known project cwd, falling back to work only when none exist", async () => {
		const openTab = vi.fn(async () => "t-new");
		useTabsStore.setState({
			tabs: [{ id: "t-other", cwd: "/work/recent-repo", status: "ready", kind: "agent", unreadDone: false }],
			activeTabId: null,
			openTab,
		});
		useSessionFolders.setState({
			folders: [{ id: "f1", name: "Work", parentId: "default", sessions: [] }],
			active: "f1",
			views: {},
			hidden: [],
		});
		(window as unknown as { omp?: unknown }).omp = {
			sessions: { list: vi.fn(async () => []) },
			events: { onSessionsChanged: vi.fn(() => () => {}) },
		};

		container = document.createElement("div") as unknown as HTMLElement;
		document.body.appendChild(container as never);
		root = createRoot(container as unknown as Element);

		await act(async () => {
			root?.render(
				<I18nProvider>
					<EmptyFolderView />
				</I18nProvider>,
			);
		});

		const startBtn = container.querySelector("button") as HTMLButtonElement | null;
		expect(startBtn).not.toBeNull();
		await act(async () => {
			startBtn?.click();
		});
		expect(openTab).toHaveBeenCalledWith({ cwd: "/work/recent-repo", folderId: "f1" });

		// When no open tabs, sessions, or sidebar workspaces exist, fall back to work: true.
		openTab.mockClear();
		useTabsStore.setState({ tabs: [], activeTabId: null, openTab });
		await act(async () => {
			startBtn?.click();
		});
		expect(openTab).toHaveBeenCalledWith({ work: true, folderId: "f1" });
	});
});
