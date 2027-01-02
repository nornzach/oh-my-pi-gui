/**
 * Sidebar integration contracts: project and projectless conversations,
 * context menus, pinned-first ordering, per-task busy gates, and tab-first opening.
 * Same linkedom + react-dom harness as TabBar.test.tsx.
 */

import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { SessionInfo } from "../../../shared/ipc-types";
import type { AgentMessage } from "../../../shared/rpc-types";
import { useSidebarRecency } from "../../hooks/use-sidebar-recency";
import { I18nProvider } from "../../lib/i18n";
import { formatChordDisplay, IS_MAC } from "../../lib/keymap";
import { useAgentPagesStore } from "../../stores/agent-pages";
import type { MessagesStore } from "../../stores/messages";
import { useNotificationsStore } from "../../stores/notifications";
import { useSchedulerStore } from "../../stores/scheduler";
import { useSessionStore } from "../../stores/session";
import { deleteSessionRuntime, sessionRuntimeStore } from "../../stores/session-runtime-context";
import { useSidebarPrefs } from "../../stores/sidebar-prefs";
import type { SubagentsStore } from "../../stores/subagents";
import { createTabRuntime } from "../../stores/tab-runtime";
import { useTabsStore } from "../../stores/tabs";
import { useToastStore } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Sidebar } from "./Sidebar";

const { document, window, Event, HTMLElement, Node } = parseHTML("<html><body></body></html>");

const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = window;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (callback: () => void) => setTimeout(callback, 0);
(HTMLElement.prototype as unknown as { select: () => void }).select = () => {};

interface TestElement {
	textContent: string | null;
	remove: () => void;
	getAttribute: (name: string) => string | null;
	querySelector: (selector: string) => TestElement | null;
	querySelectorAll: (selector: string) => TestElement[];
}

interface MockOmp {
	sidecar: {
		defaultWorkspace: Mock<() => Promise<string>>;
		selectProject: Mock<() => Promise<string | null>>;
		setProject: Mock<(cwd: string) => Promise<boolean>>;
	};
	sessions: {
		list: Mock<(scope: string) => Promise<SessionInfo[]>>;
		delete: Mock<(path: string) => Promise<void>>;
		rename: Mock<(path: string, name: string) => Promise<void>>;
		search: Mock<(query: string, scope: string) => Promise<string[]>>;
		openInNewWindow: Mock<(payload: { sessionPath?: string }) => Promise<boolean>>;
	};
	events: {
		onSessionsChanged: Mock<() => () => void>;
		onTabStatus: Mock<() => () => void>;
		onMenuAction: Mock<() => () => void>;
	};
	tabs: {
		list: Mock<() => Promise<unknown[]>>;
		spawn: Mock<(payload: unknown) => Promise<{ tabId: string; cwd?: string } | null>>;
		setActive: Mock<(tabId: string) => Promise<boolean>>;
		close: Mock<(tabId: string) => Promise<boolean>>;
		getSessionOwner: Mock<(path: string) => Promise<null>>;
	};
	prefs: {
		get: Mock<(key: string) => Promise<unknown>>;
		set: Mock<(key: string, value: unknown) => Promise<void>>;
	};
	rpc: Record<string, Mock<(...args: unknown[]) => Promise<unknown>>>;
}

function installMockOmp(sessionList: SessionInfo[]): MockOmp {
	const omp: MockOmp = {
		sidecar: {
			defaultWorkspace: vi.fn(async () => "/default/work"),
			selectProject: vi.fn(async () => null),
			setProject: vi.fn(async () => true),
		},
		sessions: {
			list: vi.fn(async () => sessionList),
			delete: vi.fn(async () => {}),
			rename: vi.fn(async () => {}),
			search: vi.fn(async () => []),
			openInNewWindow: vi.fn(async () => true),
		},
		events: {
			onSessionsChanged: vi.fn(() => () => {}),
			onTabStatus: vi.fn(() => () => {}),
			onMenuAction: vi.fn(() => () => {}),
		},
		tabs: {
			list: vi.fn(async () => []),
			spawn: vi.fn(async payload => ({
				tabId: "t-new",
				...((payload as { defaultWorkspace?: boolean }).defaultWorkspace ? { cwd: "/default/work" } : {}),
			})),
			setActive: vi.fn(async () => true),
			close: vi.fn(async () => true),
			getSessionOwner: vi.fn(async () => null),
		},
		prefs: {
			get: vi.fn(async () => null),
			set: vi.fn(async () => {}),
		},
		rpc: new Proxy({} as MockOmp["rpc"], {
			get: (target, prop) => {
				if (!(prop in target)) {
					(target as Record<string | symbol, unknown>)[prop] = vi.fn(async () => ({
						type: "response",
						command: "mock",
						success: true,
						data: {},
					}));
				}
				return (target as Record<string | symbol, unknown>)[prop];
			},
		}),
	};
	(window as unknown as { omp: MockOmp }).omp = omp;
	return omp;
}

function session(path: string, cwd: string, overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		path,
		id: path,
		title: `Session ${path}`,
		cwd,
		created: "2026-01-01T00:00:00Z",
		modified: "2026-01-01T00:00:00Z",
		messageCount: 3,
		size: 100,
		status: "complete",
		firstMessage: "hello",
		...overrides,
	};
}

let container: TestElement;
let root: Root;

async function flush(): Promise<void> {
	await act(async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		setTimeout(resolve, 0);
		await promise;
	});
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
	await flush();
}

/** Drive a React onClick/onContextMenu prop on an element; `modifiers` carries ⌘/⇧ state. */
async function fire(
	element: Element | TestElement | null,
	prop: "onClick" | "onContextMenu",
	modifiers: { metaKey?: boolean; shiftKey?: boolean } = {},
): Promise<void> {
	if (!element) throw new Error("fire: element is null");
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as Record<string, (event: unknown) => void> | undefined) : undefined;
	const handler = props?.[prop];
	if (!handler) throw new Error(`fire: ${prop} not found on element`);
	await act(async () =>
		handler({
			stopPropagation: () => {},
			preventDefault: () => {},
			clientX: 20,
			clientY: 30,
			metaKey: false,
			ctrlKey: false,
			shiftKey: false,
			...modifiers,
			currentTarget: element,
		}),
	);
	await flush();
}

function menuItemLabels(): string[] {
	return [...document.body.querySelectorAll('[role="menu"] button')].map(b => (b.textContent ?? "").trim());
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root.unmount();
		});
	}
	container?.remove();
	document.body.innerHTML = "";
	useSessionStore.getState().reset();
	useTabsStore.getState().reset();
	useSidebarPrefs.getState().reset();
	useAgentPagesStore.getState().reset();
	useNotificationsStore.getState().reset();
	useSchedulerStore.setState({ notices: [] });
	useUiStore.setState({
		panelVisible: false,
		sessionPickerOpen: false,
		hotkeysOpen: false,
		usageOpen: false,
		providersOpen: false,
		statsDashboardOpen: false,
		sidebarSessionModel: true,
		notificationBadges: true,
	});
});

const LIST = [
	session("/work/alpha/one.jsonl", "/work/alpha", { modified: "2026-01-02T00:00:00Z" }),
	session("/work/alpha/two.jsonl", "/work/alpha", { modified: "2026-01-01T00:00:00Z" }),
	session("/work/beta/three.jsonl", "/work/beta", { modified: "2026-01-03T00:00:00Z" }),
];

function seedStores(): void {
	useSessionStore.setState({ sessionId: "attached-id", cwd: "/work/alpha", isStreaming: false });
	useTabsStore.setState({
		tabs: [{ id: "t0", cwd: "/work/alpha", status: "ready", kind: "agent", unreadDone: false }],
		activeTabId: "t0",
		bundles: new Map(),
	});
}

function SidebarWithRecency() {
	useSidebarRecency();
	return <Sidebar />;
}

describe("Sidebar menus and pinned ordering", () => {
	it("keeps session tools visible and opens app-wide tools from the More menu", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const navigation = container.querySelector("[data-sidebar-navigation]");
		for (const label of ["New session", "Commands", "Search messages", "Bots", "Scheduled Tasks", "More"]) {
			expect(navigation?.textContent).toContain(label);
		}
		// Secondary hubs and app-wide tools live in More until pinned.
		expect(navigation?.textContent).not.toContain("Providers & login");
		expect(document.body.querySelector('[role="menu"]')).toBeNull();

		const more = navigation!.querySelector('[aria-label="Show more navigation"]');
		await fire(more, "onClick");
		expect(more?.getAttribute("aria-expanded")).toBe("true");
		const labels = menuItemLabels();
		for (const label of [
			"Agent Hub",
			"Tools",
			"Plugins",
			"Providers & login",
			"Usage & quotas",
			"Session stats",
			"Keyboard shortcuts",
		]) {
			expect(labels.some(item => item.includes(label))).toBe(true);
		}
		const tools = [...document.body.querySelectorAll('[role="menu"] button')].find(button =>
			(button.textContent ?? "").includes("Tools"),
		);
		await fire(tools as Element, "onClick");
		expect(useUiStore.getState().toolsOpen).toBe(true);
		expect(useUiStore.getState().workspacePage).toBe("toolsOpen");
		expect(document.body.querySelector('[role="menu"]')).toBeNull();

		await fire(more, "onClick");
		const hotkeys = [...document.body.querySelectorAll('[role="menu"] button')].find(button =>
			(button.textContent ?? "").includes("Keyboard shortcuts"),
		);
		await fire(hotkeys as Element, "onClick");
		expect(useUiStore.getState().hotkeysOpen).toBe(true);

		const commandCenter = navigation?.querySelector('button[data-command-center-entry="true"]');
		// The hover hint names the first configured chord; the tooltip lists them all.
		// Off macOS the default ⌘K becomes Ctrl+K (human-readable Windows/Linux format), listed once.
		expect(commandCenter?.textContent).toContain(IS_MAC ? "⌘K" : "Ctrl+K");
		expect(commandCenter?.getAttribute("title")).toContain(IS_MAC ? "(⌘K / ⌃K)" : "(Ctrl+K)");
		await act(async () => useUiStore.setState({ keymapOverrides: { palette: ["⌘⇧K"] } }));
		expect(commandCenter?.textContent).toContain(formatChordDisplay("⇧⌘K"));
		expect(commandCenter?.textContent).not.toContain(IS_MAC ? "⌃K" : "Ctrl+K");
		await act(async () => useUiStore.setState({ keymapOverrides: {} }));

		await act(async () => useUiStore.setState({ settingsOpen: false }));
		const settings = container.querySelector("[data-sidebar-settings]");
		await fire(settings, "onClick");
		expect(useUiStore.getState().settingsOpen).toBe(true);
	});

	it("keeps session order and timestamps when opening an older session while updating workspace recency", async () => {
		const omp = installMockOmp(LIST);
		useSessionStore.setState({ sessionId: "", cwd: "/neutral", isStreaming: false });
		useTabsStore.setState({
			tabs: [{ id: "chat", cwd: "/neutral", status: "ready", kind: "chat", unreadDone: false }],
			activeTabId: "chat",
			bundles: new Map(),
		});
		useSidebarPrefs.setState({ hydrated: true });
		await mount(<SidebarWithRecency />);
		// Non-active workspaces start collapsed and render no rows; expand alpha
		// so its session order is inspectable.
		const alphaToggle = [...container.querySelectorAll("button")].find(button =>
			(button.textContent ?? "").includes("alpha"),
		);
		await fire(alphaToggle as unknown as TestElement, "onClick");

		const workspaceOrder = () =>
			[...container.querySelectorAll("[data-workspace-group]")].map(element =>
				(element as unknown as Element).getAttribute("data-workspace-group"),
			);
		const alphaSessionOrder = () =>
			[...container.querySelectorAll('[data-session-group="/work/alpha"] .omp-sidebar-session-row')].map(
				element => element.textContent ?? "",
			);

		expect(workspaceOrder()).toEqual(["/work/beta", "/work/alpha"]);
		expect(alphaSessionOrder()[0]).toContain("Session /work/alpha/one");
		const priorRows = alphaSessionOrder();

		await act(async () => {
			useTabsStore.setState({
				tabs: [{ id: "agent", cwd: "/work/alpha", status: "ready", kind: "agent", unreadDone: false }],
				activeTabId: "agent",
			});
			useSessionStore.setState({
				sessionId: "/work/alpha/two.jsonl",
				sessionFile: "/work/alpha/two.jsonl",
				cwd: "/work/alpha",
			});
		});
		await flush();

		expect(workspaceOrder()).toEqual(["/work/alpha", "/work/beta"]);
		expect(alphaSessionOrder()).toEqual(priorRows);
		expect(useSidebarPrefs.getState().workspaceLastUsed["/work/alpha"]).toBeGreaterThan(0);
		expect(omp.prefs.set).toHaveBeenCalledWith(
			"sidebar",
			expect.objectContaining({
				workspaceLastUsed: expect.objectContaining({ "/work/alpha": expect.any(Number) }),
			}),
		);
	});

	it("sorted by name, workspaces keep their order when a session is opened, and the choice persists (#55)", async () => {
		const omp = installMockOmp(LIST);
		useSessionStore.setState({ sessionId: "", cwd: "/neutral", isStreaming: false });
		useTabsStore.setState({
			tabs: [{ id: "chat", cwd: "/neutral", status: "ready", kind: "chat", unreadDone: false }],
			activeTabId: "chat",
			bundles: new Map(),
		});
		useSidebarPrefs.setState({ hydrated: true });
		await mount(<SidebarWithRecency />);
		const workspaceOrder = () =>
			[...container.querySelectorAll("[data-workspace-group]")].map(element =>
				(element as unknown as Element).getAttribute("data-workspace-group"),
			);
		// Last-used order puts beta (the newest session) first.
		expect(workspaceOrder()).toEqual(["/work/beta", "/work/alpha"]);

		await fire(container.querySelector("[data-workspace-sort]"), "onClick");
		expect(workspaceOrder()).toEqual(["/work/alpha", "/work/beta"]);
		expect(omp.prefs.set).toHaveBeenCalledWith("sidebar", expect.objectContaining({ workspaceSort: "name" }));

		await act(async () => {
			useTabsStore.setState({
				tabs: [{ id: "agent", cwd: "/work/beta", status: "ready", kind: "agent", unreadDone: false }],
				activeTabId: "agent",
			});
			useSessionStore.setState({
				sessionId: "/work/beta/three.jsonl",
				sessionFile: "/work/beta/three.jsonl",
				cwd: "/work/beta",
			});
		});
		await flush();
		expect(workspaceOrder()).toEqual(["/work/alpha", "/work/beta"]);
	});

	it("opens a projectless agent session directly from the sidebar over an active project", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		expect(container.querySelector('[aria-label="Choose workspace mode"]')).toBeNull();
		await fire(container.querySelector("[data-sidebar-new-agent]"), "onClick");
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		expect(omp.tabs.spawn).toHaveBeenCalledExactlyOnceWith({
			cwd: undefined,
			sessionPath: undefined,
			kind: "agent",
			defaultWorkspace: true,
			worktree: undefined,
		});
		expect(omp.tabs.setActive).toHaveBeenCalledWith("t-new");
		expect(useTabsStore.getState()).toMatchObject({
			activeTabId: "t-new",
			tabs: expect.arrayContaining([
				expect.objectContaining({ id: "t0", cwd: "/work/alpha" }),
				expect.objectContaining({ id: "t-new", kind: "agent", cwd: "/default/work" }),
			]),
		});
	});

	it("creates a project agent tab without re-rooting the current chat", async () => {
		const omp = installMockOmp(LIST);
		useSessionStore.setState({ sessionId: "chat", cwd: "/work/alpha", isStreaming: false });
		useTabsStore.setState({
			tabs: [{ id: "chat", cwd: "/work/alpha", status: "ready", kind: "chat", unreadDone: false }],
			activeTabId: "chat",
			bundles: new Map(),
		});
		await mount(<Sidebar />);

		await fire(
			container.querySelector('[data-workspace-group="/work/alpha"] [aria-label="New session in alpha"]'),
			"onClick",
		);

		expect(omp.tabs.spawn).toHaveBeenCalledWith({
			cwd: "/work/alpha",
			kind: "agent",
			sessionPath: undefined,
			worktree: undefined,
		});
		expect(omp.sidecar.setProject).not.toHaveBeenCalled();
	});

	it("opens the existing global session picker from the header", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		await fire(
			container.querySelector('[aria-label="Find a session to open"], [aria-label="查找并打开会话"]'),
			"onClick",
		);

		expect(useUiStore.getState().sessionPickerOpen).toBe(true);
	});

	it("uses visible vertical signal lights for session state", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const rows = container.querySelectorAll(".omp-sidebar-session-row");
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every(row => row.querySelector(".omp-signal-light") !== null)).toBe(true);
		expect(rows.every(row => row.querySelector(".omp-signal-light--active") === null)).toBe(true);
		expect(rows[0]?.querySelector('[aria-label="Completed"]')).not.toBeNull();
	});

	it("uses the open tab's live status instead of the session file's stale completion status", async () => {
		const attached = session("/work/alpha/mine.jsonl", "/work/alpha", { id: "attached-id", status: "complete" });
		installMockOmp([attached]);
		seedStores();
		useTabsStore.setState({
			tabs: [
				{
					id: "t0",
					cwd: "/work/alpha",
					status: "ready",
					kind: "agent",
					sessionId: "attached-id",
					unreadDone: false,
				},
			],
		});
		await mount(<Sidebar />);

		const signal = () => container.querySelector('[data-active="true"] .omp-signal-light') as unknown as Element;
		expect(signal().getAttribute("aria-label")).toBe("Ready");
		expect(signal().getAttribute("style")).toContain("--omp-dim");

		await act(async () => {
			useTabsStore.setState({ tabs: [{ ...useTabsStore.getState().tabs[0]!, status: "running" }] });
		});
		expect(signal().getAttribute("aria-label")).toBe("Working");
		expect(signal().className).toContain("omp-signal-light--active");
	});

	it("lines every session title up under its group icon, with the status light in that slot", async () => {
		installMockOmp([...LIST, session("/work/alpha/chat.jsonl", "/work/alpha", { kind: "chat" })]);
		seedStores();
		await mount(<Sidebar />);

		expect(container.querySelectorAll("[data-sidebar-workspace-icon]").length).toBeGreaterThan(0);
		const chatRow = container.querySelector('[data-session-group="__projectless__"] [data-session-kind="chat"]');
		const groupedAgentRow = container.querySelector('[data-session-group="/work/alpha"] [data-session-kind="agent"]');
		for (const row of [chatRow, groupedAgentRow]) {
			expect(row).not.toBeNull();
			expect(row?.querySelector("[data-sidebar-session-icon] .omp-signal-light")).not.toBeNull();
		}
	});

	it("right-click on a workspace header opens the agent-only 7-item group menu including Remove workspace (UX-B02)", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const header = container.querySelector('[data-workspace-group="/work/alpha"]');
		expect(header).not.toBeUndefined();
		await fire(header as unknown as TestElement, "onContextMenu");

		const labels = menuItemLabels();
		expect(labels.some(label => label.includes("New agent session here"))).toBe(true);
		expect(labels.some(label => label.includes("New chat session here"))).toBe(false);
		expect(labels.some(label => label.includes("New worktree tab here"))).toBe(true);
		expect(labels.some(label => label.includes("Edit project"))).toBe(true);
		expect(labels.some(label => label.includes("Select sessions"))).toBe(true);
		expect(labels.some(label => label.includes("Pin to top"))).toBe(true);
		expect(labels.some(label => label.includes("Remove workspace"))).toBe(true);
		expect(labels.some(label => label.includes("Delete"))).toBe(true);
		expect(labels.some(label => label.includes("Remove project from list"))).toBe(false);
		expect(labels).toHaveLength(7);
	});

	it("removes a workspace entry/pin without deleting session files on disk when sessions exist (UX-B02)", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);
		await act(async () => {
			await useSidebarPrefs.getState().addWorkspace("/work/alpha");
			await useSidebarPrefs.getState().toggleGroupPin("/work/alpha");
			await useSidebarPrefs.getState().setGroupAlias("/work/alpha", "Alpha Custom");
		});
		await flush();

		const header = container.querySelector('[data-workspace-group="/work/alpha"]');
		expect(header).not.toBeNull();
		await fire(header as unknown as TestElement, "onContextMenu");

		const removeItem = [...document.body.querySelectorAll('[role="menu"] button')].find(
			button => (button.textContent ?? "").trim() === "Remove workspace",
		);
		expect(removeItem).toBeDefined();
		await fire(removeItem as Element, "onClick");

		expect(useSidebarPrefs.getState().registeredWorkspaces).not.toContain("/work/alpha");
		expect(useSidebarPrefs.getState().pinnedGroups).not.toContain("/work/alpha");
		expect(useSidebarPrefs.getState().groupAliases["/work/alpha"]).toBeUndefined();
		expect(omp.sessions.delete).not.toHaveBeenCalled();
	});

	it("removes an empty registered project from the list instead of offering a dead delete (#76)", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);
		await act(async () => {
			await useSidebarPrefs.getState().addWorkspace("/work/empty");
		});
		await flush();

		const header = container.querySelector('[data-workspace-group="/work/empty"]');
		expect(header).not.toBeNull();
		await fire(header as unknown as TestElement, "onContextMenu");

		const labels = menuItemLabels();
		expect(labels.some(label => label.includes("Remove project from list"))).toBe(true);
		expect(labels.some(label => label.includes("Delete sessions"))).toBe(false);

		const removeItem = [...document.body.querySelectorAll('[role="menu"] button')].find(button =>
			(button.textContent ?? "").includes("Remove project from list"),
		);
		await fire(removeItem as Element, "onClick");

		expect(useSidebarPrefs.getState().registeredWorkspaces).toEqual([]);
		expect(container.querySelector('[data-workspace-group="/work/empty"]')).toBeNull();
	});

	it("offers filing even before the first folder exists and pins the chosen session", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const row = [...document.querySelectorAll('div[role="button"]')].find(el =>
			(el.textContent ?? "").includes("Session /work/alpha/one"),
		);
		expect(row).not.toBeUndefined();
		await fire(row as Element, "onContextMenu");

		const labels = menuItemLabels();
		for (const expected of [
			"Open",
			"Open in new window",
			"Copy session ID",
			"Reference in composer",
			"Copy session link",
			"Add to folders",
			"Rename",
			"Pin to top",
			"Archive",
			"Select",
			"Delete",
		]) {
			expect(
				labels.some(label => label.includes(expected)),
				`missing item: ${expected}`,
			).toBe(true);
		}

		const pinItem = [...document.body.querySelectorAll('[role="menu"] button')].find(button =>
			(button.textContent ?? "").includes("Pin to top"),
		);
		await fire(pinItem as Element, "onClick");
		expect(omp.rpc.setSessionPinned).toHaveBeenCalledWith("/work/alpha/one.jsonl", true);
	});

	it("copies session ID, copies session link, and inserts a composer reference from the session context menu", async () => {
		const target = session("/work/alpha/ref.jsonl", "/work/alpha", { id: "sess-ref-123" });
		installMockOmp([target, ...LIST]);
		seedStores();
		const writeText = vi.fn(async () => {});
		vi.stubGlobal("navigator", { clipboard: { writeText } });
		const inserted: Array<{ text?: string }> = [];
		const onInsert = (event: Event) => {
			inserted.push((event as CustomEvent<{ text?: string }>).detail);
		};
		window.addEventListener("omp:insert-mention", onInsert);
		try {
			await mount(<Sidebar />);
			const row = () =>
				[...document.querySelectorAll('div[role="button"]')].find(el =>
					(el.textContent ?? "").includes("Session /work/alpha/ref"),
				);

			await fire(row() as Element, "onContextMenu");
			const copyIdBtn = [...document.body.querySelectorAll('[role="menu"] button')].find(b =>
				(b.textContent ?? "").includes("Copy session ID"),
			);
			await fire(copyIdBtn as Element, "onClick");
			expect(writeText).toHaveBeenCalledWith("sess-ref-123");

			await fire(row() as Element, "onContextMenu");
			const copyLinkBtn = [...document.body.querySelectorAll('[role="menu"] button')].find(b =>
				(b.textContent ?? "").includes("Copy session link"),
			);
			await fire(copyLinkBtn as Element, "onClick");
			expect(writeText).toHaveBeenCalledWith("omp://session/sess-ref-123");

			await fire(row() as Element, "onContextMenu");
			const insertBtn = [...document.body.querySelectorAll('[role="menu"] button')].find(b =>
				(b.textContent ?? "").includes("Reference in composer"),
			);
			await fire(insertBtn as Element, "onClick");
			expect(inserted).toEqual([{ text: "session://sess-ref-123", tabId: undefined }]);
		} finally {
			window.removeEventListener("omp:insert-mention", onInsert);
			vi.unstubAllGlobals();
		}
	});

	it("rename and delete stay enabled for idle tasks while another task runs", async () => {
		const attached = session("/work/alpha/mine.jsonl", "/work/alpha", { id: "attached-id" });
		const omp = installMockOmp([attached, ...LIST]);
		seedStores();
		useSessionStore.setState({ isStreaming: true });
		await mount(<Sidebar />);

		// The attached running task stays protected.
		const attachedRow = [...document.querySelectorAll('div[role="button"]')].find(el =>
			(el.textContent ?? "").includes("Session /work/alpha/mine"),
		);
		await fire(attachedRow as Element, "onContextMenu");
		const renameItem = [...document.body.querySelectorAll('[role="menu"] button')].find(b =>
			(b.textContent ?? "").includes("Rename"),
		);
		expect((renameItem as HTMLButtonElement | undefined)?.disabled).toBe(true);
		await fire(document.body.querySelector('[role="menu"] button') as Element, "onClick");

		// An idle sibling remains editable and deletable despite the active run.
		const foreignRow = [...document.querySelectorAll('div[role="button"]')].find(el =>
			(el.textContent ?? "").includes("Session /work/alpha/one"),
		);
		await fire(foreignRow as Element, "onContextMenu");
		const foreignMenu = [...document.body.querySelectorAll('[role="menu"] button')];
		const idleRename = foreignMenu.find(b => (b.textContent ?? "").includes("Rename"));
		const idleDelete = foreignMenu.find(b => (b.textContent ?? "").includes("Delete"));
		expect((idleRename as HTMLButtonElement | undefined)?.disabled).toBe(false);
		expect((idleDelete as HTMLButtonElement | undefined)?.disabled).toBe(false);
		await fire(idleRename as Element, "onClick");
		const input = container.querySelector(
			'input[value="Session /work/alpha/one.jsonl"]',
		) as unknown as HTMLInputElement;
		expect(input).not.toBeNull();
		const inputRecord = input as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(inputRecord).find(key => key.startsWith("__reactProps$"));
		const inputProps = propsKey
			? (inputRecord[propsKey] as {
					onChange: (event: { target: { value: string } }) => void;
					onBlur: (event: { currentTarget: { value: string } }) => void;
				})
			: undefined;
		if (!inputProps) throw new Error("rename input React props missing");
		await act(async () => {
			inputProps.onChange({ target: { value: "Renamed idle task" } });
		});
		await act(async () => {
			inputProps.onBlur({ currentTarget: { value: "Renamed idle task" } });
		});
		await flush();
		expect(omp.sessions.rename).toHaveBeenCalledWith("/work/alpha/one.jsonl", "Renamed idle task");
	});

	it("clicking an idle task opens it in a new tab by default", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		useSessionStore.setState({ isStreaming: true });
		await mount(<Sidebar />);

		const row = [...document.querySelectorAll('div[role="button"]')].find(el =>
			(el.textContent ?? "").includes("Session /work/alpha/one"),
		);
		await fire(row as unknown as Element, "onClick");

		expect(omp.tabs.spawn).toHaveBeenCalledWith({
			cwd: "/work/alpha",
			kind: "agent",
			sessionPath: "/work/alpha/one.jsonl",
			worktree: undefined,
		});
		expect(omp.sessions.openInNewWindow).not.toHaveBeenCalled();
	});

	it("brings a background tab back from its agent page, found by its session file", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		// Main reports a tab's session file at once; the sidecar's id comes later.
		useTabsStore.setState({
			tabs: [
				{ id: "t0", cwd: "/work/alpha", status: "ready", kind: "agent", unreadDone: false },
				{
					id: "t1",
					cwd: "/work/alpha",
					status: "ready",
					kind: "agent",
					unreadDone: false,
					sessionPath: "/work/alpha/two.jsonl",
				},
			],
			activeTabId: "t0",
			bundles: new Map(),
		});
		useAgentPagesStore.setState({ pages: { t1: [{ agentId: "a1", pinned: false }] }, shown: { t1: "a1" } });
		const originalSwitch = useTabsStore.getState().switchTab;
		const switchTab = vi.fn(async (_id: string) => {});
		useTabsStore.setState({ switchTab });
		try {
			await mount(<Sidebar />);
			const row = [...document.querySelectorAll('div[role="button"]')].find(el =>
				(el.textContent ?? "").includes("Session /work/alpha/two"),
			);
			await fire(row as unknown as Element, "onClick");

			expect(useAgentPagesStore.getState().shown.t1).toBeNull();
			expect(switchTab).toHaveBeenCalledWith("t1");
			expect(omp.tabs.spawn).not.toHaveBeenCalled();
		} finally {
			useTabsStore.setState({ switchTab: originalSwitch });
		}
	});

	it("groups a moved fork under its own project while its parent stays behind", async () => {
		const parent = session("/work/original/root.jsonl", "/work/original");
		const moved = session("/work/alpha/fork.jsonl", "/work/alpha", { parentSessionPath: parent.path });
		installMockOmp([parent, moved]);
		seedStores();
		await mount(<Sidebar />);
		expect(container.querySelector('[data-session-group="/work/alpha"]')?.textContent).toContain(moved.title);
		expect(container.querySelector('[data-workspace-group="/work/original"]')).not.toBeNull();
	});

	it("lists legacy Work and tool-free chats together while keeping the project group and chat kind", async () => {
		const chat = session("/work/alpha/chat.jsonl", "/work/alpha", { kind: "chat" });
		const agent = session("/work/alpha/agent.jsonl", "/work/alpha");
		const work = session("/default/work/personal.jsonl", "/default/work");
		const omp = installMockOmp([chat, agent, work]);
		seedStores();
		await mount(<Sidebar />);

		const workspace = container.querySelector('[data-session-group="/work/alpha"]');
		const projectless = container.querySelector('[data-session-group="__projectless__"]');
		expect(workspace?.textContent).toContain("Session /work/alpha/agent");
		expect(workspace?.textContent).not.toContain("Session /work/alpha/chat");
		expect(projectless?.textContent).toContain("Session /work/alpha/chat");
		expect(projectless?.textContent).toContain("Session /default/work/personal");
		expect(container.querySelector('[data-workspace-group="/default/work"]')).toBeNull();
		const chatRow = [...projectless!.querySelectorAll('div[role="button"]')].find(element =>
			(element.textContent ?? "").includes("Session /work/alpha/chat"),
		);
		await fire(chatRow as unknown as Element, "onClick");
		expect(omp.tabs.spawn).toHaveBeenLastCalledWith({
			cwd: "/work/alpha",
			kind: "chat",
			sessionPath: "/work/alpha/chat.jsonl",
			worktree: undefined,
		});
	});

	it("keeps archived project and projectless conversations in the same archive", async () => {
		const work = session("/default/work/personal.jsonl", "/default/work");
		const project = session("/work/alpha/archived.jsonl", "/work/alpha");
		installMockOmp([work, project, ...LIST]);
		seedStores();
		useSidebarPrefs.setState({ archivedSessions: [work.path, project.path], hydrated: true });
		await mount(<Sidebar />);

		const archive = container.querySelector("[data-archived-section]");
		await fire(archive?.querySelector("button[aria-expanded]") ?? null, "onClick");
		expect(archive?.textContent).toContain(work.title);
		expect(archive?.textContent).toContain(project.title);
	});

	it("keeps the active task protected while it is compacting", async () => {
		const attached = session("/work/alpha/mine.jsonl", "/work/alpha", { id: "attached-id" });
		installMockOmp([attached]);
		seedStores();
		useSessionStore.setState({ isCompacting: true });
		await mount(<Sidebar />);

		const row = [...document.querySelectorAll('div[role="button"]')].find(el =>
			(el.textContent ?? "").includes("Session /work/alpha/mine"),
		);
		await fire(row as Element, "onContextMenu");
		const items = [...document.body.querySelectorAll('[role="menu"] button')];
		expect((items.find(item => (item.textContent ?? "").includes("Rename")) as HTMLButtonElement).disabled).toBe(
			true,
		);
		expect((items.find(item => (item.textContent ?? "").includes("Delete")) as HTMLButtonElement).disabled).toBe(
			true,
		);
	});

	it("workspace rows expose one menu and can create an agent tab from it", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const header = container.querySelector('[data-workspace-group="/work/alpha"]') as unknown as Element;
		expect(header.querySelectorAll('button[aria-haspopup="menu"]')).toHaveLength(1);
		await fire(header, "onContextMenu");
		const add = [...document.querySelectorAll('[role="menuitem"]')].find(item =>
			item.textContent?.includes("New agent session here"),
		);
		await fire(add ?? null, "onClick");
		expect(omp.tabs.spawn).toHaveBeenCalledWith({
			cwd: "/work/alpha",
			kind: "agent",
			sessionPath: undefined,
			worktree: undefined,
		});
	});

	it.each(["beta", "empty"])("opens a new conversation from the %s project row", async project => {
		const omp = installMockOmp(LIST);
		seedStores();
		const cwd = `/work/${project}`;
		await useSidebarPrefs.getState().addWorkspace("/work/empty");
		useUiStore.getState().openPlugins();
		await mount(<Sidebar />);

		const header = container.querySelector(`[data-workspace-group="${cwd}"]`);
		await fire(header?.querySelector(`button[aria-label="New session in ${project}"]`) ?? null, "onClick");

		expect(omp.tabs.spawn).toHaveBeenCalledExactlyOnceWith({
			cwd,
			kind: "agent",
			sessionPath: undefined,
			worktree: undefined,
		});
		expect(useUiStore.getState().pluginsOpen).toBe(false);
		expect(useTabsStore.getState().activeTabId).toBe("t-new");
	});

	it("renders collapsed groups as absent from the DOM instead of inert subtrees", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const alphaHeader = [...container.querySelectorAll("button")].find(button =>
			(button.textContent ?? "").includes("alpha"),
		);
		// Active workspace expanded; other groups render nothing at all — a
		// long-lived install must not build hundreds of hidden rows per refresh.
		const alphaContent = () =>
			container.querySelector('[data-session-group="/work/alpha"]') as unknown as Element | null;
		expect(alphaContent()?.getAttribute("data-state")).toBe("expanded");
		expect(container.querySelector('[data-session-group="/work/beta"]')).toBeNull();

		await fire(alphaHeader as unknown as TestElement, "onClick");
		expect(alphaContent()).toBeNull();

		await fire(alphaHeader as unknown as TestElement, "onClick");
		expect(alphaContent()?.getAttribute("data-state")).toBe("expanded");
	});

	it("pinned groups sort before unpinned; pinned sessions sort first inside their group", async () => {
		installMockOmp(LIST);
		seedStores();
		useSidebarPrefs.setState({
			pinnedGroups: ["/work/alpha"],
			pinnedSessions: ["/work/alpha/two.jsonl"],
			hydrated: true,
		});
		await mount(<Sidebar />);

		const headers = [...container.querySelectorAll("button")]
			.filter(b => (b.textContent ?? "").match(/alpha|beta/i))
			.map(b => (b.textContent ?? "").trim());
		expect(headers[0]).toContain("alpha");

		const rows = [...document.querySelectorAll('div[role="button"]')].map(el => (el.textContent ?? "").trim());
		const oneIndex = rows.findIndex(text => text.includes("Session /work/alpha/one"));
		const twoIndex = rows.findIndex(text => text.includes("Session /work/alpha/two"));
		expect(twoIndex).toBeGreaterThanOrEqual(0);
		expect(oneIndex).toBeGreaterThanOrEqual(0);
		expect(twoIndex).toBeLessThan(oneIndex);
	});

	it("session titles truncate in place and hover actions do not claim row width", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const row = [...document.querySelectorAll(".omp-sidebar-session-row")].find(el =>
			(el.textContent ?? "").includes("Session /work/alpha/one"),
		);
		expect(row).toBeDefined();
		const title = row?.querySelector(".omp-sidebar-title");
		const actions = row?.querySelector(".omp-sidebar-session-actions");
		expect(title).not.toBeNull();
		expect(title?.className).toContain("truncate");
		expect(actions).not.toBeNull();
		expect(actions?.className).not.toMatch(/\bw-\d|\bwidth/);
		expect(row?.querySelector("[data-overflow]")).toBeNull();
	});

	it("asks before removing a session transcript, and only deletes once confirmed", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const row = [...document.querySelectorAll(".omp-sidebar-session-row")].find(el =>
			(el.textContent ?? "").includes("Session /work/alpha/one"),
		) as unknown as Element;
		await fire(row.querySelector('[aria-label="Delete session"]') as Element, "onClick");

		// Queued, not executed: the trash click must never reach the hard delete.
		expect(omp.sessions.delete).not.toHaveBeenCalled();
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();
		const dialog = row.nextElementSibling;
		expect(dialog?.textContent).toContain("/work/alpha/one");
		expect(dialog?.textContent).toContain("cannot be undone");

		const buttons = [...(dialog?.querySelectorAll("button") ?? [])];
		await fire(buttons.find(b => (b.textContent ?? "").trim() === "Cancel") as unknown as Element, "onClick");
		expect(omp.sessions.delete).not.toHaveBeenCalled();
		expect(document.body.querySelector('[role="dialog"]')).toBeNull();

		await fire(row.querySelector('[aria-label="Delete session"]') as Element, "onClick");
		const confirm = [...(row.nextElementSibling?.querySelectorAll("button") ?? [])].find(
			b => (b.textContent ?? "").trim() === "Delete",
		) as unknown as Element;
		await fire(confirm, "onClick");
		expect(omp.sessions.delete).toHaveBeenCalledWith("/work/alpha/one.jsonl");
	});

	it.each(["row", "menu"])(
		"deletes only the targeted background session from the %s when confirmation is off",
		async source => {
			const omp = installMockOmp(LIST);
			seedStores();
			const previous = useUiStore.getState().confirmSessionDelete;
			useUiStore.setState({ confirmSessionDelete: false });
			try {
				await mount(<Sidebar />);
				const row = [...document.querySelectorAll(".omp-sidebar-session-row")].find(el =>
					el.textContent?.includes("Session /work/alpha/one"),
				);
				if (source === "menu") await fire(row as Element, "onContextMenu");
				const action =
					source === "menu"
						? [...document.body.querySelectorAll('[role="menu"] button')].find(
								button => button.textContent?.trim() === "Delete",
							)
						: row?.querySelector('[aria-label="Delete session"]');
				await fire(action as Element, "onClick");
				expect(document.body.querySelector('[role="dialog"]')).toBeNull();
				expect(omp.sessions.delete.mock.calls).toEqual([["/work/alpha/one.jsonl"]]);
			} finally {
				useUiStore.setState({ confirmSessionDelete: previous });
			}
		},
	);

	it.each(["deleted", "vetoed"])("keeps moved files and their pin together when deletion is %s", async result => {
		const before = session("/work/alpha/before.jsonl", "/work/alpha", {
			id: "before-id",
			title: "Moved session",
			created: "2026-01-01T00:00:00Z",
			modified: "2026-01-01T00:00:00Z",
		});
		const after = session("/work/alpha/after.jsonl", "/work/alpha", {
			id: "after-id",
			title: "Moved session",
			created: "2026-01-02T00:00:00Z",
			modified: "2026-01-03T00:00:00Z",
			parentSessionPath: "before-id",
			continuationOf: "before-id",
		});
		const omp = installMockOmp([before, after]);
		seedStores();
		if (result === "vetoed") {
			useSessionStore.setState({ sessionId: after.id });
			omp.rpc.dropSession.mockResolvedValue({
				type: "response",
				command: "drop_session",
				success: true,
				data: { cancelled: true },
			});
		}
		useSidebarPrefs.setState({ pinnedSessions: [before.path], hydrated: true });
		await mount(<Sidebar />);

		const rows = [...document.querySelectorAll(".omp-sidebar-session-row")].filter(el =>
			(el.textContent ?? "").includes("Moved session"),
		);
		expect(rows).toHaveLength(1);
		expect(useSidebarPrefs.getState().pinnedSessions).toEqual([after.path]);

		await fire(rows[0]?.querySelector('[aria-label="Delete session"]') as unknown as Element, "onClick");
		const confirm = [...document.body.querySelectorAll('[role="group"] button')].find(
			b => (b.textContent ?? "").trim() === "Delete",
		) as unknown as Element;
		await fire(confirm, "onClick");
		if (result === "vetoed") {
			expect(omp.rpc.dropSession).toHaveBeenCalledOnce();
			expect(omp.sessions.delete).not.toHaveBeenCalled();
			expect(useSidebarPrefs.getState().pinnedSessions).toEqual([after.path]);
			return;
		}

		// Left on disk, the older file would come straight back as a row.
		expect(omp.sessions.delete.mock.calls.map(call => call[0])).toEqual([after.path, before.path]);
		expect(useSidebarPrefs.getState().pinnedSessions).toEqual([]);
	});

	it("names the whole workspace and its session count before a group delete", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const header = container.querySelector('[data-workspace-group="/work/alpha"]') as unknown as Element;
		await fire(header, "onContextMenu");
		const items = [...document.body.querySelectorAll('[role="menu"] button')];
		await fire(items.find(b => (b.textContent ?? "").includes("Delete")) as unknown as Element, "onClick");

		expect(omp.sessions.delete).not.toHaveBeenCalled();
		const dialog = document.body.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("alpha");
		expect(dialog?.textContent).toContain("2");
		expect(dialog?.textContent).toContain("permanently deletes the session files");

		await fire(
			[...document.body.querySelectorAll('[role="dialog"] button')].find(
				b => (b.textContent ?? "").trim() === "Delete",
			) as unknown as Element,
			"onClick",
		);
		// Both alpha sessions, and nothing from the other workspace.
		expect(omp.sessions.delete.mock.calls.map(call => call[0]).sort()).toEqual([
			"/work/alpha/one.jsonl",
			"/work/alpha/two.jsonl",
		]);
	});
});

describe("Sidebar split pairs (gui#30)", () => {
	const titles = (root: ParentNode, selector: string) =>
		[...root.querySelectorAll(selector)].map(el => el.querySelector(".omp-sidebar-title")?.textContent ?? "");

	it("draws a pair's sessions together in one frame and marks a pair whose partner is listed elsewhere", async () => {
		installMockOmp([
			session("/work/alpha/newest.jsonl", "/work/alpha", { modified: "2026-01-05T00:00:00Z" }),
			...LIST,
		]);
		seedStores();
		const tab = (id: string, sessionPath: string) => ({
			id,
			cwd: "/work/alpha",
			status: "ready" as const,
			kind: "agent" as const,
			unreadDone: false,
			sessionPath,
		});
		const shown = { axis: "columns" as const, firstTabId: "t1", secondTabId: "t0", ratio: 0.5 };
		useTabsStore.setState({
			tabs: [
				tab("t0", "/work/alpha/newest.jsonl"),
				tab("t1", "/work/alpha/two.jsonl"),
				tab("t2", "/work/alpha/one.jsonl"),
				tab("t3", "/work/beta/three.jsonl"),
			],
			activeTabId: "t0",
			groups: [shown, { axis: "rows", firstTabId: "t2", secondTabId: "t3", ratio: 0.5 }],
			split: shown,
		});
		await mount(<Sidebar />);

		// The pair takes the place of its more recent session, in pane order.
		expect(titles(document, '[data-session-group="/work/alpha"] .omp-sidebar-session-row')).toEqual([
			"Session /work/alpha/two.jsonl",
			"Session /work/alpha/newest.jsonl",
			"Session /work/alpha/one.jsonl",
		]);
		const frames = [...document.querySelectorAll("[data-sidebar-pair]")];
		expect(frames).toHaveLength(1);
		expect(frames[0]?.getAttribute("data-on-screen")).toBe("true");
		expect(titles(frames[0] as ParentNode, ".omp-sidebar-session-row")).toEqual([
			"Session /work/alpha/two.jsonl",
			"Session /work/alpha/newest.jsonl",
		]);
		// Its partner sits in another workspace: the row names it instead.
		const one = [...document.querySelectorAll(".omp-sidebar-session-row")].find(el =>
			(el.textContent ?? "").includes("alpha/one"),
		);
		expect(one?.querySelector('[aria-label="Split with “Session /work/beta/three.jsonl”"]')).not.toBeNull();
	});

	it("keeps a paired session's family under it, inside the frame", async () => {
		installMockOmp([
			session("/work/alpha/newest.jsonl", "/work/alpha", { modified: "2026-01-05T00:00:00Z" }),
			session("/work/alpha/fork.jsonl", "/work/alpha", {
				title: "Fork of two",
				parentSessionPath: "/work/alpha/two.jsonl",
			}),
			...LIST,
		]);
		seedStores();
		const tab = (id: string, sessionPath: string) => ({
			id,
			cwd: "/work/alpha",
			status: "ready" as const,
			kind: "agent" as const,
			unreadDone: false,
			sessionPath,
		});
		const shown = { axis: "columns" as const, firstTabId: "t1", secondTabId: "t0", ratio: 0.5 };
		useTabsStore.setState({
			tabs: [tab("t0", "/work/alpha/newest.jsonl"), tab("t1", "/work/alpha/two.jsonl")],
			activeTabId: "t0",
			groups: [shown],
			split: shown,
		});
		await mount(<Sidebar />);

		const two = [...document.querySelectorAll(".omp-sidebar-session-row")].find(el =>
			(el.textContent ?? "").includes("alpha/two"),
		);
		await fire(two?.querySelector(".omp-sidebar-agent-pill") as unknown as Element, "onClick");
		const frame = document.querySelector("[data-sidebar-pair]");
		expect(titles(frame as ParentNode, ".omp-sidebar-session-row")).toEqual([
			"Session /work/alpha/two.jsonl",
			"Fork of two",
			"Session /work/alpha/newest.jsonl",
		]);
	});
});

describe("Sidebar bulk selection", () => {
	const row = (title: string) =>
		[...document.querySelectorAll(".omp-sidebar-session-row")].find(el =>
			(el.textContent ?? "").includes(title),
		) as unknown as Element;
	const titles = (selector: string) =>
		[...document.querySelectorAll(selector)].map(el => el.querySelector(".omp-sidebar-title")?.textContent ?? "");
	const bulkBar = () => document.body.querySelector("[data-sidebar-bulk]");

	it("archives ⌘-clicked sessions out of their workspace and restores them from Archived", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		useSidebarPrefs.setState({ hydrated: true });
		await mount(<Sidebar />);

		// A ⌘-click selects instead of opening the session.
		await fire(row("Session /work/alpha/one"), "onClick", { metaKey: true });
		await fire(row("Session /work/alpha/two"), "onClick", { metaKey: true });
		expect(omp.tabs.spawn).not.toHaveBeenCalled();
		expect(bulkBar()?.textContent).toContain("2 selected");

		await fire(document.body.querySelector("[data-sidebar-bulk-archive]"), "onClick");
		expect(bulkBar()).toBeNull();
		expect(container.querySelector('[data-workspace-group="/work/alpha"]')).toBeNull();
		const archived = container.querySelector("[data-archived-section]");
		expect(archived?.textContent).toContain("Archived");
		expect(archived?.textContent).toContain("2");
		expect(omp.prefs.set).toHaveBeenLastCalledWith(
			"sidebar",
			expect.objectContaining({ archivedSessions: ["/work/alpha/one.jsonl", "/work/alpha/two.jsonl"] }),
		);

		// Archived rows stay one expand away and come back the same way.
		await fire(archived?.querySelector("button[aria-expanded]") as unknown as Element, "onClick");
		await fire(row("Session /work/alpha/one"), "onClick", { metaKey: true });
		await fire(row("Session /work/alpha/two"), "onClick", { metaKey: true });
		const restore = document.body.querySelector("[data-sidebar-bulk-archive]");
		expect(restore?.getAttribute("aria-label")).toBe("Unarchive selected");
		await fire(restore, "onClick");
		expect(container.querySelector("[data-archived-section]")).toBeNull();
		expect(container.querySelector('[data-workspace-group="/work/alpha"]')).not.toBeNull();
		expect(useSidebarPrefs.getState().archivedSessions).toEqual([]);
	});

	it("selects the drawn rows between two clicks on ⇧-click", async () => {
		installMockOmp([
			session("/work/alpha/newest.jsonl", "/work/alpha", { modified: "2026-01-05T00:00:00Z" }),
			...LIST,
		]);
		seedStores();
		await mount(<Sidebar />);
		expect(titles(".omp-sidebar-session-row")).toEqual([
			"Session /work/alpha/newest.jsonl",
			"Session /work/alpha/one.jsonl",
			"Session /work/alpha/two.jsonl",
		]);

		await fire(container.querySelector("[data-sidebar-select]"), "onClick");
		await fire(row("Session /work/alpha/newest"), "onClick");
		await fire(row("Session /work/alpha/two"), "onClick", { shiftKey: true });

		expect(titles('.omp-sidebar-session-row[data-selected="true"]')).toEqual([
			"Session /work/alpha/newest.jsonl",
			"Session /work/alpha/one.jsonl",
			"Session /work/alpha/two.jsonl",
		]);
		// The collapsed beta workspace is not part of the drawn range.
		expect(bulkBar()?.textContent).toContain("3 selected");
	});

	it("deletes the selected idle sessions, leaves a running one, and forgets their pins", async () => {
		const omp = installMockOmp([
			session("/work/alpha/run.jsonl", "/work/alpha", { status: "pending", modified: "2026-01-05T00:00:00Z" }),
			...LIST,
		]);
		seedStores();
		useSidebarPrefs.setState({ hydrated: true, pinnedSessions: ["/work/alpha/one.jsonl"] });
		await mount(<Sidebar />);

		await fire(container.querySelector("[data-sidebar-select]"), "onClick");
		await fire(document.body.querySelector('[aria-label="Select all shown"]'), "onClick");
		expect(bulkBar()?.textContent).toContain("3 selected");
		await fire(document.body.querySelector("[data-sidebar-bulk-delete]"), "onClick");

		// Queued behind the dialog, which names the count before anything is removed.
		expect(omp.sessions.delete).not.toHaveBeenCalled();
		expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("Delete 3 selected sessions?");
		await fire(
			[...document.body.querySelectorAll('[role="dialog"] button')].find(
				b => (b.textContent ?? "").trim() === "Delete",
			) as unknown as Element,
			"onClick",
		);

		expect(omp.sessions.delete.mock.calls.map(call => call[0]).sort()).toEqual([
			"/work/alpha/one.jsonl",
			"/work/alpha/two.jsonl",
		]);
		expect(useSidebarPrefs.getState().pinnedSessions).toEqual([]);
		expect(useToastStore.getState().toasts.map(toast => toast.message)).toContain(
			"1 running sessions were left in place.",
		);
		expect(bulkBar()).toBeNull();
	});
});

describe("Sidebar selection keys", () => {
	async function press(target: unknown, key: string, modifiers: { metaKey?: boolean } = {}): Promise<boolean> {
		const event = new Event("keydown", { bubbles: true, cancelable: true });
		Object.assign(event, { key, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...modifiers });
		await act(async () => {
			(target as { dispatchEvent: (event: Event) => boolean }).dispatchEvent(event);
		});
		await flush();
		return event.defaultPrevented;
	}

	it("ends selection on Escape and marks the key handled, so the turn-abort handler skips it", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);
		await fire(container.querySelector("[data-sidebar-select]"), "onClick");
		expect(document.body.querySelector("[data-sidebar-bulk]")).not.toBeNull();

		expect(await press(document.body, "Escape")).toBe(true);
		expect(document.body.querySelector("[data-sidebar-bulk]")).toBeNull();
		// Out of selection mode, Escape is left for the rest of the window.
		expect(await press(document.body, "Escape")).toBe(false);
	});

	it("selects every shown row on ⌘A and asks before deleting on ⌫, with focus in the sidebar", async () => {
		const omp = installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);
		await fire(container.querySelector("[data-sidebar-select]"), "onClick");
		const row = document.querySelector(".omp-sidebar-session-row");

		expect(await press(row, "a", { metaKey: true })).toBe(true);
		expect(document.body.querySelector("[data-sidebar-bulk]")?.textContent).toContain("2 selected");
		await press(row, "Backspace");
		expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain("Delete 2 selected sessions?");
		expect(omp.sessions.delete).not.toHaveBeenCalled();
	});
});

describe("Sidebar session-list failures", () => {
	it("names the failed read instead of claiming there are no sessions", async () => {
		const omp = installMockOmp([]);
		omp.sessions.list.mockRejectedValue(new Error("session index unreadable"));
		seedStores();
		await mount(<Sidebar />);

		// A read that never answered is not a read that found nothing: the dashed
		// "No code sessions yet" card is a false all-clear about the user's history.
		const text = document.body.textContent ?? "";
		expect(text).toContain("Could not load your sessions.");
		expect(text).toContain("session index unreadable");
		expect(text).not.toContain("No code sessions yet");

		const callsBeforeRetry = omp.sessions.list.mock.calls.length;
		const retry = [...document.body.querySelectorAll("button")].find(b => (b.textContent ?? "") === "Retry");
		if (!retry) throw new Error("retry button not found");
		await fire(retry as unknown as Element, "onClick");
		await flush();
		expect(omp.sessions.list.mock.calls.length).toBeGreaterThan(callsBeforeRetry);
	});
});

describe("Sidebar session hierarchy", () => {
	it("nests a subagent session under its parent instead of listing it as a peer", async () => {
		const parent = session("/work/alpha/parent.jsonl", "/work/alpha", {
			id: "parent-id",
			title: "Main session",
			modified: "2026-01-01T00:00:00Z",
		});
		const child = session("/work/alpha/parent/agent.jsonl", "/work/alpha", {
			id: "agent",
			subagent: true,
			title: "reply with OK only",
			modified: "2026-01-03T00:00:00Z",
			parentSessionPath: "/work/alpha/parent.jsonl",
		});
		const nested = session("/work/alpha/parent/agent/helper.jsonl", "/work/alpha", {
			id: "helper",
			subagent: true,
			title: "count from 1 to 30",
			modified: "2026-01-04T00:00:00Z",
			parentSessionPath: "/work/alpha/parent/agent.jsonl",
		});
		const peer = session("/work/alpha/other.jsonl", "/work/alpha", {
			title: "Other session",
			modified: "2026-01-02T00:00:00Z",
		});
		installMockOmp([child, peer, nested, parent]);
		seedStores();
		await mount(<Sidebar />);

		const titles = () =>
			[...document.querySelectorAll('[data-session-group="/work/alpha"] .omp-sidebar-title')].map(
				element => element.textContent,
			);
		const rowOf = (title: string) =>
			[...document.querySelectorAll(".omp-sidebar-session-row")].find(element =>
				(element.textContent ?? "").includes(title),
			);
		const button = (label: string, row: Element | undefined) =>
			[...(row?.querySelectorAll("button") ?? [])].find(entry => entry.getAttribute("aria-label") === label);

		// The child is the newest file, but it stays under the parent, folded,
		// and that family sorts by the child's activity ahead of the older peer.
		expect(titles()).toEqual(["Main session", "Other session"]);
		const parentRow = rowOf("Main session");
		expect(parentRow?.getAttribute("aria-expanded")).toBe("false");
		const pill = button("1 session started from this one", parentRow);
		expect(pill?.textContent).toBe("1");
		// One disclosure per row, in the status slot: the title column does not move.
		expect(parentRow?.querySelectorAll("button[aria-label='Show sessions started from this one']").length).toBe(1);
		expect(rowOf("Other session")?.querySelector("[data-sidebar-session-icon]")).not.toBeNull();

		await fire(pill as unknown as Element, "onClick");
		expect(titles()).toEqual(["Main session", "reply with OK only", "Other session"]);
		const childRow = rowOf("reply with OK only");
		expect(childRow?.getAttribute("data-session-depth")).toBe("1");
		expect(childRow?.getAttribute("data-session-parent")).toBe("/work/alpha/parent.jsonl");

		await fire(button("Show sessions started from this one", childRow) as unknown as Element, "onClick");
		expect(titles()).toEqual(["Main session", "reply with OK only", "count from 1 to 30", "Other session"]);
		const nestedRow = rowOf("count from 1 to 30");
		expect(nestedRow?.getAttribute("data-session-depth")).toBe("2");
		expect(nestedRow?.getAttribute("data-session-parent")).toBe("/work/alpha/parent/agent.jsonl");

		await fire(button("Hide sessions started from this one", rowOf("Main session")) as unknown as Element, "onClick");
		expect(titles()).toEqual(["Main session", "Other session"]);
	});

	it("lists an open tab's agents once, under its one arrow, with its forks and earlier transcripts", async () => {
		const parent = session("/work/alpha/parent.jsonl", "/work/alpha", { id: "parent-id", title: "Main session" });
		const transcript = session("/work/alpha/parent/Rain.jsonl", "/work/alpha", {
			id: "rain-id",
			subagent: true,
			title: "Rain transcript",
			parentSessionPath: "/work/alpha/parent.jsonl",
		});
		// A transcript no agent row stands for (an agent of an earlier turn) stays listed.
		const earlier = session("/work/alpha/parent/Snow.jsonl", "/work/alpha", {
			id: "snow-id",
			subagent: true,
			title: "Snow transcript",
			modified: "2026-01-02T00:00:00Z",
			parentSessionPath: "/work/alpha/parent.jsonl",
		});
		const fork = session("/work/alpha/fork.jsonl", "/work/alpha", {
			id: "fork-id",
			title: "Forked session",
			parentSessionPath: "/work/alpha/parent.jsonl",
		});
		installMockOmp([parent, transcript, earlier, fork]);
		seedStores();
		useTabsStore.setState({
			tabs: [
				{
					id: "t1",
					cwd: "/work/alpha",
					status: "ready",
					kind: "agent",
					unreadDone: false,
					sessionPath: "/work/alpha/parent.jsonl",
				},
			],
			activeTabId: "t1",
		});
		createTabRuntime("t1");
		sessionRuntimeStore<MessagesStore>("t1", "messages")!.setState({
			messages: [
				{ role: "user", content: "write essays" },
				{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "task", arguments: {} }] },
				{ role: "user", content: "thanks" },
			] as AgentMessage[],
		});
		sessionRuntimeStore<SubagentsStore>("t1", "subagents")!
			.getState()
			.setSnapshots([
				{
					id: "Rain",
					index: 0,
					agent: "task",
					description: "Essay Rain",
					status: "completed",
					lastUpdate: 1,
					parentToolCallId: "c1",
					sessionFile: "/work/alpha/parent/Rain.jsonl",
				},
			]);
		try {
			await mount(<Sidebar />);
			const parentRow = [...document.querySelectorAll(".omp-sidebar-session-row")].find(row =>
				(row.textContent ?? "").includes("Main session"),
			);
			// One agent, one earlier transcript and one fork behind one arrow; the
			// agent's own transcript is the agent row, not another entry.
			expect(parentRow?.getAttribute("aria-expanded")).toBe("false");
			expect(parentRow?.querySelector(".omp-sidebar-agent-pill")?.textContent).toBe("3");
			expect(parentRow?.querySelectorAll("[data-sidebar-session-icon] button").length).toBe(1);

			await fire(parentRow?.querySelector(".omp-sidebar-agent-pill") as unknown as Element, "onClick");
			const group = document.querySelector('[data-session-group="/work/alpha"]');
			expect(
				[...(group?.querySelectorAll(".omp-sidebar-agent-row, .omp-sidebar-session-row") ?? [])].map(row =>
					row.classList.contains("omp-sidebar-agent-row")
						? `agent:${row.textContent}`
						: row.querySelector(".omp-sidebar-title")?.textContent,
				),
			).toEqual(["Main session", "agent:Essay Rain", "Snow transcript", "Forked session"]);
		} finally {
			deleteSessionRuntime("t1");
		}
	});

	it("archives a session with its family and brings the family back from a child", async () => {
		const parent = session("/work/alpha/parent.jsonl", "/work/alpha", { id: "parent-id", title: "Main session" });
		const transcript = session("/work/alpha/parent/Rain.jsonl", "/work/alpha", {
			id: "rain-id",
			subagent: true,
			title: "Rain transcript",
			parentSessionPath: "/work/alpha/parent.jsonl",
		});
		// A subagent that ran in another folder still belongs to its session's project.
		const fork = session("/work/alpha/fork.jsonl", "/tmp/worktree", {
			id: "fork-id",
			title: "Forked session",
			parentSessionPath: "/work/alpha/parent.jsonl",
		});
		const other = session("/work/alpha/other.jsonl", "/work/alpha", { title: "Other session" });
		installMockOmp([parent, transcript, fork, other]);
		seedStores();
		useSidebarPrefs.setState({ archivedSessions: ["/work/alpha/parent.jsonl"], hydrated: true });
		useSidebarPrefs.setState({ setSessionsArchived: vi.fn(async () => {}) });
		await mount(<Sidebar />);

		const titlesIn = (selector: string) =>
			[...document.querySelectorAll(`${selector} .omp-sidebar-session-row .omp-sidebar-title`)].map(
				element => element.textContent,
			);
		expect(titlesIn('[data-session-group="/work/alpha"]')).toEqual(["Other session"]);
		expect(document.querySelector('[data-session-group="/tmp/worktree"]')).toBeNull();

		const archivedHeader = [...document.querySelectorAll("[data-archived-section] button")].find(element =>
			(element.textContent ?? "").includes("Archived"),
		);
		// The parent and its fork count; the subagent transcript sits inside the parent.
		expect(document.querySelector("[data-archived-section] .omp-sidebar-group-count")?.textContent).toBe("2");
		await fire(archivedHeader as unknown as Element, "onClick");
		expect(titlesIn("[data-archived-section]")).toEqual(["Main session"]);
		const parentRow = [...document.querySelectorAll("[data-archived-section] .omp-sidebar-session-row")][0];
		await fire(parentRow?.querySelector(".omp-sidebar-agent-pill") as unknown as Element, "onClick");
		expect(titlesIn("[data-archived-section]").sort()).toEqual(["Forked session", "Main session", "Rain transcript"]);

		const forkRow = [...document.querySelectorAll("[data-archived-section] .omp-sidebar-session-row")].find(row =>
			(row.textContent ?? "").includes("Forked session"),
		);
		await fire(forkRow as unknown as Element, "onContextMenu");
		const unarchive = [...document.body.querySelectorAll('[role="menu"] button')].find(
			item => (item.textContent ?? "").trim() === "Unarchive",
		);
		await fire(unarchive as unknown as Element, "onClick");
		expect(useSidebarPrefs.getState().setSessionsArchived).toHaveBeenCalledWith(["/work/alpha/parent.jsonl"], false);
	});

	it("opens the family that holds the session on screen", async () => {
		const parent = session("/work/alpha/parent.jsonl", "/work/alpha", { id: "parent-id", title: "Main session" });
		const child = session("/work/alpha/fork.jsonl", "/work/alpha", {
			id: "fork-id",
			title: "Forked session",
			parentSessionPath: "/work/alpha/parent.jsonl",
		});
		installMockOmp([parent, child]);
		seedStores();
		useSessionStore.setState({ sessionId: "fork-id" });
		await mount(<Sidebar />);

		const rows = [...document.querySelectorAll('[data-session-group="/work/alpha"] .omp-sidebar-session-row')];
		expect(rows.map(row => row.querySelector(".omp-sidebar-title")?.textContent)).toEqual([
			"Main session",
			"Forked session",
		]);
		expect(rows[0]?.getAttribute("aria-expanded")).toBe("true");
		expect(rows[1]?.getAttribute("data-active")).toBe("true");
	});

	it("shows model badges by default and hides them when sidebarSessionModel is turned off (#102)", async () => {
		const parent = session("/work/alpha/parent.jsonl", "/work/alpha", {
			id: "parent-id",
			title: "Main session",
			model: "anthropic/claude-sonnet-4",
		});
		const child = session("/work/alpha/fork.jsonl", "/work/alpha", {
			id: "fork-id",
			title: "Forked session",
			parentSessionPath: "/work/alpha/parent.jsonl",
			forkTrigger: "fork",
			model: "anthropic/claude-sonnet-4",
		});
		installMockOmp([parent, child]);
		seedStores();
		useSessionStore.setState({ sessionId: "fork-id" });
		await mount(<Sidebar />);

		expect(document.querySelectorAll(".omp-session-model-badge").length).toBe(2);
		expect(document.querySelector('[data-fork-trigger="fork"]')).toBeNull();

		await act(async () => {
			useUiStore.getState().setSidebarSessionModel(false);
		});

		expect(document.querySelectorAll(".omp-session-model-badge").length).toBe(0);
		expect(document.querySelector('[data-fork-trigger="fork"]')).not.toBeNull();
	});
});

describe("Sidebar per-section session folding", () => {
	function makeAlphaSessions(count: number): SessionInfo[] {
		return Array.from({ length: count }, (_, index) =>
			session(`/work/alpha/s-${index + 1}.jsonl`, "/work/alpha", {
				id: `id-${index + 1}`,
				title: `Session ${index + 1}`,
				modified: new Date(Date.UTC(2026, 0, 1, 12, count - index)).toISOString(),
			}),
		);
	}

	it("renders all 6 sessions without a show-more button when at the limit", async () => {
		installMockOmp(makeAlphaSessions(6));
		seedStores();
		await mount(<Sidebar />);

		const group = document.querySelector('[data-session-group="/work/alpha"]');
		expect(group?.querySelectorAll(".omp-sidebar-session-row").length).toBe(6);
		expect(group?.querySelector("[data-sidebar-show-more]")).toBeNull();
		expect(group?.querySelector("[data-sidebar-show-less]")).toBeNull();
	});

	it("folds sessions past 6 behind Show {count} more and toggles expand/collapse", async () => {
		installMockOmp(makeAlphaSessions(9));
		seedStores();
		await mount(<Sidebar />);

		const groupSelector = '[data-session-group="/work/alpha"]';
		expect(document.querySelectorAll(`${groupSelector} .omp-sidebar-session-row`).length).toBe(6);
		const showMore = document.querySelector(`${groupSelector} [data-sidebar-show-more="/work/alpha"]`);
		expect(showMore?.textContent?.trim()).toBe("Show 3 more");

		await fire(showMore as unknown as Element, "onClick");
		expect(document.querySelectorAll(`${groupSelector} .omp-sidebar-session-row`).length).toBe(9);
		expect(document.querySelector(`${groupSelector} [data-sidebar-show-more]`)).toBeNull();

		const showLess = document.querySelector(`${groupSelector} [data-sidebar-show-less="/work/alpha"]`);
		expect(showLess?.textContent?.trim()).toBe("Show less");

		await fire(showLess as unknown as Element, "onClick");
		expect(document.querySelectorAll(`${groupSelector} .omp-sidebar-session-row`).length).toBe(6);
		expect(
			document.querySelector(`${groupSelector} [data-sidebar-show-more="/work/alpha"]`)?.textContent?.trim(),
		).toBe("Show 3 more");
	});

	it("keeps an active overflow session visible while folding the remaining overflow sessions", async () => {
		installMockOmp(makeAlphaSessions(9));
		seedStores();
		useSessionStore.setState({ sessionId: "id-9" });
		await mount(<Sidebar />);

		const groupSelector = '[data-session-group="/work/alpha"]';
		const titles = [...document.querySelectorAll(`${groupSelector} .omp-sidebar-session-row .omp-sidebar-title`)].map(
			element => element.textContent,
		);
		expect(titles).toEqual([
			"Session 1",
			"Session 2",
			"Session 3",
			"Session 4",
			"Session 5",
			"Session 6",
			"Session 9",
		]);
		expect(
			document.querySelector(`${groupSelector} [data-sidebar-show-more="/work/alpha"]`)?.textContent?.trim(),
		).toBe("Show 2 more");
	});

	it("keeps bulk-selected overflow sessions visible when collapsing and sets aria-expanded", async () => {
		installMockOmp(makeAlphaSessions(9));
		seedStores();
		await mount(<Sidebar />);

		const groupSelector = '[data-session-group="/work/alpha"]';
		const showMore = document.querySelector(`${groupSelector} [data-sidebar-show-more="/work/alpha"]`);
		expect(showMore?.getAttribute("aria-expanded")).toBe("false");

		await fire(showMore as unknown as Element, "onClick");
		const showLess = document.querySelector(`${groupSelector} [data-sidebar-show-less="/work/alpha"]`);
		expect(showLess?.getAttribute("aria-expanded")).toBe("true");

		// Select Session 8 in bulk-selection mode, then collapse the section.
		const rows = [...document.querySelectorAll(`${groupSelector} .omp-sidebar-session-row`)];
		await fire(rows[7] as unknown as Element, "onClick", { metaKey: true });
		await fire(showLess as unknown as Element, "onClick");

		const titles = [...document.querySelectorAll(`${groupSelector} .omp-sidebar-session-row .omp-sidebar-title`)].map(
			element => element.textContent,
		);
		expect(titles).toEqual([
			"Session 1",
			"Session 2",
			"Session 3",
			"Session 4",
			"Session 5",
			"Session 6",
			"Session 8",
		]);
		expect(
			document.querySelector(`${groupSelector} [data-sidebar-show-more="/work/alpha"]`)?.textContent?.trim(),
		).toBe("Show 2 more");
	});

	it("omits Show less when the only overflow session is already pinned visible", async () => {
		installMockOmp(makeAlphaSessions(7));
		seedStores();
		useSessionStore.setState({ sessionId: "id-7" });
		await mount(<Sidebar />);

		const groupSelector = '[data-session-group="/work/alpha"]';
		expect(document.querySelectorAll(`${groupSelector} .omp-sidebar-session-row`).length).toBe(7);
		expect(document.querySelector(`${groupSelector} [data-sidebar-show-more]`)).toBeNull();
		expect(document.querySelector(`${groupSelector} [data-sidebar-show-less]`)).toBeNull();
	});

	it("shows Scheduled Tasks unread dot only for scheduler notices and respects notificationBadges (#127)", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const scheduledNav = () => container.querySelector('[data-nav-item="scheduled-tasks"]');
		const unreadDot = () => scheduledNav()?.querySelector("[data-nav-unread]") ?? null;
		expect(scheduledNav()).not.toBeNull();
		expect(unreadDot()).toBeNull();

		// Ordinary session completion / error notifications must NOT light up Scheduled Tasks.
		await act(async () => {
			useNotificationsStore.getState().push({
				kind: "turn",
				tone: "done",
				title: "Session finished",
			});
		});
		expect(unreadDot()).toBeNull();

		// Unread scheduler task notice lights up Scheduled Tasks when notificationBadges is enabled.
		await act(async () => {
			useSchedulerStore.setState({
				notices: [
					{
						id: "notice-1",
						target: { view: "runs", runId: "run-1" },
						title: "Daily summary",
						body: "Completed",
						tone: "done",
						createdAt: Date.now(),
						read: false,
					},
				],
			});
		});
		expect(unreadDot()).not.toBeNull();

		// Turning off notificationBadges hides the sidebar unread dot completely.
		await act(async () => {
			useUiStore.setState({ notificationBadges: false });
		});
		expect(unreadDot()).toBeNull();
	});
});

describe("Sidebar navigation drag-and-drop sorting (#135)", () => {
	interface MockDataTransfer {
		effectAllowed: string;
		dropEffect: string;
		setData: (type: string, value: string) => void;
		getData: (type: string) => string;
	}

	function createDataTransfer(): MockDataTransfer {
		const store = new Map<string, string>();
		return {
			effectAllowed: "none",
			dropEffect: "none",
			setData: (type: string, value: string) => {
				store.set(type, value);
			},
			getData: (type: string) => store.get(type) ?? "",
		};
	}

	async function fireDrag(
		element: Element | TestElement | null,
		prop: "onDragStart" | "onDragOver" | "onDragLeave" | "onDrop" | "onDragEnd",
		options: {
			dataTransfer: MockDataTransfer;
			clientY?: number;
			rect?: { top: number; height: number };
			relatedTarget?: Element | TestElement | null;
		},
	): Promise<void> {
		if (!element) throw new Error(`fireDrag: element is null for ${prop}`);
		if (options.rect) {
			(element as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
				({
					top: options.rect!.top,
					height: options.rect!.height,
					bottom: options.rect!.top + options.rect!.height,
					left: 0,
					right: 200,
					width: 200,
					x: 0,
					y: options.rect!.top,
					toJSON: () => ({}),
				}) as DOMRect;
		}
		const record = element as unknown as Record<string, unknown>;
		const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
		const props = propsKey ? (record[propsKey] as Record<string, (event: unknown) => void> | undefined) : undefined;
		const handler = props?.[prop];
		if (!handler) throw new Error(`fireDrag: ${prop} not found on element`);
		await act(async () =>
			handler({
				stopPropagation: () => {},
				preventDefault: () => {},
				clientX: 40,
				clientY: options.clientY ?? 0,
				dataTransfer: options.dataTransfer,
				currentTarget: element,
				relatedTarget: options.relatedTarget ?? null,
			}),
		);
		await flush();
	}

	function primaryNavOrder(): string[] {
		return [...container.querySelectorAll("[data-sidebar-primary-nav] [data-nav-item]")].map(
			el => el.getAttribute("data-nav-item") ?? "",
		);
	}

	it("shows top/bottom insertion line based on cursor half, suppresses no-op seams, and reorders on drop", async () => {
		installMockOmp(LIST);
		seedStores();
		useSidebarPrefs.setState({ pinnedNavIds: ["commands", "search", "agents"], hydrated: true });
		await mount(<Sidebar />);

		const navItem = (id: string) => container.querySelector(`[data-nav-item="${id}"]`);
		const dt = createDataTransfer();

		await fireDrag(navItem("commands"), "onDragStart", { dataTransfer: dt });

		// Dragging item 0 onto itself is a no-op -> no indicator.
		await fireDrag(navItem("commands"), "onDragOver", {
			dataTransfer: dt,
			rect: { top: 0, height: 32 },
			clientY: 28,
		});
		expect(navItem("commands")?.getAttribute("data-nav-drop")).toBeNull();

		// Dragging item 0 onto the upper half of item 1 ("before" i+1) is a no-op -> suppressed.
		await fireDrag(navItem("search"), "onDragOver", {
			dataTransfer: dt,
			rect: { top: 32, height: 32 },
			clientY: 36,
		});
		expect(navItem("search")?.getAttribute("data-nav-drop")).toBeNull();

		// Dragging item 0 onto the lower half of item 1 ("after") shows bottom indicator and no inset ring.
		await fireDrag(navItem("search"), "onDragOver", {
			dataTransfer: dt,
			rect: { top: 32, height: 32 },
			clientY: 58,
		});
		expect(navItem("search")?.getAttribute("data-nav-drop")).toBe("after");
		expect((navItem("search") as unknown as Element).className).not.toContain("ring-2");

		// Leaving to a child inside the same item keeps the indicator; leaving outside clears it.
		const innerSpan = navItem("search")?.querySelector("span") ?? null;
		await fireDrag(navItem("search"), "onDragLeave", { dataTransfer: dt, relatedTarget: innerSpan });
		expect(navItem("search")?.getAttribute("data-nav-drop")).toBe("after");
		await fireDrag(navItem("search"), "onDragLeave", { dataTransfer: dt, relatedTarget: null });
		expect(navItem("search")?.getAttribute("data-nav-drop")).toBeNull();

		// Drop on lower half of "search" moves "commands" after "search" -> [search, commands, agents].
		await fireDrag(navItem("search"), "onDragOver", {
			dataTransfer: dt,
			rect: { top: 32, height: 32 },
			clientY: 58,
		});
		await fireDrag(navItem("search"), "onDrop", {
			dataTransfer: dt,
			rect: { top: 32, height: 32 },
			clientY: 58,
		});
		expect(primaryNavOrder()).toEqual(["search", "commands", "agents"]);
		expect(navItem("search")?.getAttribute("data-nav-drop")).toBeNull();

		// Now drag item 1 ("commands") onto lower half of item 0 ("search", i.e. "after" i-1) -> no-op suppressed.
		const dt2 = createDataTransfer();
		await fireDrag(navItem("commands"), "onDragStart", { dataTransfer: dt2 });
		await fireDrag(navItem("search"), "onDragOver", {
			dataTransfer: dt2,
			rect: { top: 0, height: 32 },
			clientY: 26,
		});
		expect(navItem("search")?.getAttribute("data-nav-drop")).toBeNull();

		// Moving to the upper half of item 0 shows "before" and drops before "search".
		await fireDrag(navItem("search"), "onDragOver", {
			dataTransfer: dt2,
			rect: { top: 0, height: 32 },
			clientY: 4,
		});
		expect(navItem("search")?.getAttribute("data-nav-drop")).toBe("before");
		await fireDrag(navItem("search"), "onDrop", {
			dataTransfer: dt2,
			rect: { top: 0, height: 32 },
			clientY: 4,
		});
		expect(primaryNavOrder()).toEqual(["commands", "search", "agents"]);
	});

	it("keeps inset ring on More button when unpinning and supports dragging items from More after a primary item", async () => {
		installMockOmp(LIST);
		seedStores();
		useSidebarPrefs.setState({ pinnedNavIds: ["commands", "search", "agents"], hydrated: true });
		await mount(<Sidebar />);

		const navItem = (id: string) => container.querySelector(`[data-nav-item="${id}"]`);
		const moreButton = () => container.querySelector('[aria-label="Show more navigation"]');
		const dt = createDataTransfer();

		// Drag primary item over More -> inset ring shown, cleared on leave, unpins on drop.
		await fireDrag(navItem("search"), "onDragStart", { dataTransfer: dt });
		await fireDrag(moreButton(), "onDragOver", { dataTransfer: dt });
		expect((moreButton() as unknown as Element).className).toContain("ring-2 ring-inset");
		await fireDrag(moreButton(), "onDragLeave", { dataTransfer: dt, relatedTarget: null });
		expect((moreButton() as unknown as Element).className).not.toContain("ring-2");

		await fireDrag(moreButton(), "onDragOver", { dataTransfer: dt });
		await fireDrag(moreButton(), "onDrop", { dataTransfer: dt });
		expect(primaryNavOrder()).toEqual(["commands", "agents"]);

		// Open More menu and drag "search" onto the lower half of "commands" -> inserts after "commands".
		await fire(moreButton(), "onClick");
		const moreSearch = document.body.querySelector('[data-more-nav-item="search"]');
		expect(moreSearch).not.toBeNull();
		const dt2 = createDataTransfer();
		await fireDrag(moreSearch, "onDragStart", { dataTransfer: dt2 });
		await fireDrag(navItem("commands"), "onDragOver", {
			dataTransfer: dt2,
			rect: { top: 0, height: 32 },
			clientY: 28,
		});
		expect(navItem("commands")?.getAttribute("data-nav-drop")).toBe("after");
		await fireDrag(navItem("commands"), "onDrop", {
			dataTransfer: dt2,
			rect: { top: 0, height: 32 },
			clientY: 28,
		});
		expect(primaryNavOrder()).toEqual(["commands", "search", "agents"]);
	});

	it("moreMenu yields Escape and Tab while a covering dialog is open, then closes on Escape once the dialog closes", async () => {
		installMockOmp(LIST);
		seedStores();
		await mount(<Sidebar />);

		const moreButton = container.querySelector('[aria-label="Show more navigation"]');
		await fire(moreButton, "onClick");
		expect(document.body.querySelector("[data-sidebar-more-menu]")).not.toBeNull();

		const covering = document.createElement("div");
		covering.setAttribute("role", "dialog");
		document.body.appendChild(covering);

		const escOverDialog = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
		const tabOverDialog = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Tab" });
		await act(async () => {
			document.dispatchEvent(escOverDialog);
			document.dispatchEvent(tabOverDialog);
		});
		expect(escOverDialog.defaultPrevented).toBe(false);
		expect(tabOverDialog.defaultPrevented).toBe(false);
		expect(document.body.querySelector("[data-sidebar-more-menu]")).not.toBeNull();

		covering.remove();
		const plainEsc = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" });
		await act(async () => {
			document.dispatchEvent(plainEsc);
		});
		expect(plainEsc.defaultPrevented).toBe(true);
		expect(document.body.querySelector("[data-sidebar-more-menu]")).toBeNull();
	});

	it("marks providers, usage, stats, and hotkeys navigation items as active when their workspace page is open", async () => {
		installMockOmp(LIST);
		seedStores();
		useSidebarPrefs.setState({ pinnedNavIds: ["providers", "usage", "stats", "hotkeys"] });
		await mount(<Sidebar />);

		const cases = [
			["providers", () => useUiStore.getState().openProviders()],
			["usage", () => useUiStore.getState().openUsage()],
			["stats", () => useUiStore.getState().openStatsDashboard()],
			["hotkeys", () => useUiStore.getState().openHotkeys()],
		] as const;

		for (const [id, open] of cases) {
			await act(async () => open());
			expect(container.querySelector(`[data-nav-item="${id}"]`)?.getAttribute("aria-current")).toBe("page");
		}
	});
});
