import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../lib/i18n";
import { useMessagesStore } from "../../stores/messages";
import { useSessionStore } from "../../stores/session";
import { useToolsStore } from "../../stores/tools";
import { useUiStore } from "../../stores/ui";
import { TitleBar } from "./TitleBar";

const { document, window, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
Object.assign(window as unknown as Record<string, number>, { innerHeight: 768, innerWidth: 1024 });
Object.assign(globalThis, { document, window, Event, HTMLElement, Element, Node, IS_REACT_ACT_ENVIRONMENT: true });

interface TestButton {
	title: string;
	click: () => void;
}

interface TestElement {
	textContent: string | null;
	remove: () => void;
	querySelectorAll: (selector: string) => TestButton[];
}

const sessions = {
	list: vi.fn(async () => []),
	delete: vi.fn(async () => {}),
	rename: vi.fn(async () => {}),
};
const events = {
	onSessionsChanged: vi.fn(() => () => {}),
};
const getSessionStats = vi.fn(async () => ({
	type: "response" as const,
	command: "get_session_stats",
	success: true as const,
	data: {
		sessionId: "session-1",
		userMessages: 1,
		assistantMessages: 1,
		toolCalls: 1,
		toolResults: 1,
		totalMessages: 3,
		tokens: { input: 100, output: 1_100, reasoning: 0, cacheRead: 200, cacheWrite: 100, total: 1_500 },
		premiumRequests: 0,
		cost: 0.1234,
	},
}));
const setSessionName = vi.fn(async (_name: string) => ({
	type: "response" as const,
	command: "set_session_name",
	success: true as const,
}));
const getGitChanges = vi.fn(async () => ({
	type: "response" as const,
	command: "get_git_changes",
	success: true as const,
	data: { isRepo: false, files: [] as { path: string }[] },
}));
const moveSession = vi.fn(async (cwd: string) => ({
	type: "response" as const,
	command: "move_session",
	success: true as const,
	data: { cwd },
}));
const showOpenDialog = vi.fn(async () => undefined as string[] | undefined);
(
	window as unknown as {
		omp: {
			sessions: typeof sessions;
			events: typeof events;
			system: { showOpenDialog: typeof showOpenDialog };
			rpc: {
				getSessionStats: typeof getSessionStats;
				setSessionName: typeof setSessionName;
				getGitChanges: typeof getGitChanges;
				moveSession: typeof moveSession;
			};
		};
	}
).omp = {
	sessions,
	events,
	system: { showOpenDialog },
	rpc: { getSessionStats, setSessionName, getGitChanges, moveSession },
};

let container: TestElement;
let root: Root;

async function mount(): Promise<void> {
	container = document.createElement("div") as unknown as TestElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as globalThis.Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<TitleBar />
			</I18nProvider>,
		);
	});
}

afterEach(async () => {
	if (root) {
		await act(async () => {
			root.unmount();
		});
	}
	container?.remove();
	useSessionStore.getState().reset();
	useMessagesStore.getState().reset();
	useToolsStore.getState().reset();
	useUiStore.getState().closeSessionOverlays();
	useUiStore.setState({ panelVisible: false, panelTab: "overview", diffScope: "repository", sidebarVisible: true });
	getSessionStats.mockRestore();
	getGitChanges.mockReset();
	getGitChanges.mockImplementation(async () => ({
		type: "response" as const,
		command: "get_git_changes",
		success: true as const,
		data: { isRepo: false, files: [] },
	}));
	showOpenDialog.mockReset();
	moveSession.mockReset();
	vi.clearAllMocks();
});

describe("TitleBar", () => {
	it("shows a compact right-side status dot with authoritative session usage in its tooltip and overflow menu", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "session-1", cwd: "/tmp/project" });
		useMessagesStore.setState({
			messages: [{ role: "assistant", timestamp: 1_000, duration: 2_000 }],
		});
		useToolsStore.setState({
			activeTools: new Map([
				[
					"tool-1",
					{
						toolName: "read",
						args: {},
						status: "done",
						partialResult: null,
						streamingArgs: "",
						result: null,
						isError: false,
						startTime: 3_000,
						endTime: 6_000,
					},
				],
			]),
		});
		await mount();
		await act(async () => Promise.resolve());

		// Minimal top bar: right-side status dot + NotificationBell + overflow ("...") + right panel toggle
		// while the sidebar is visible (sidebar owns its own collapse button).
		const visibleButtons = container.querySelectorAll("button");
		expect(visibleButtons).toHaveLength(3);
		expect(visibleButtons[0]?.title).toBe("Notifications");
		expect(visibleButtons[1]?.title).toBe("Session actions");
		expect(visibleButtons[2]?.title).toBe("Review changes and files");

		const statusDot = container.querySelectorAll(".omp-signal-light")[0] as unknown as HTMLElement | undefined;
		expect(statusDot).toBeDefined();
		expect(container.querySelectorAll(".omp-signal-light--active")).toHaveLength(0);
		expect(statusDot?.getAttribute("title")).toContain("$0.1234");
		expect(statusDot?.getAttribute("title")).toContain("50%");
		expect(getSessionStats).toHaveBeenCalledTimes(1);

		// Opening "..." surfaces the streamlined session & reading-view actions without scrolling clutter.
		await act(async () => visibleButtons[1]?.click());
		const items = Array.from(document.querySelectorAll("[data-menu-item]"));
		expect(items).toHaveLength(8);
		expect(items.some(item => item.textContent?.includes("1.5k tokens · $0.123 · 5.0s"))).toBe(true);
		expect(items.some(item => item.textContent?.includes("Change workspace folder…"))).toBe(true);
		const viewItem = items.find(item => item.textContent?.includes("View & reading controls")) as unknown as
			| TestButton
			| undefined;
		expect(viewItem).toBeDefined();

		// Selecting "View & reading controls" opens ViewControlsPopover cleanly from "...".
		await act(async () => viewItem?.click());
		expect(document.querySelector('[role="dialog"][aria-label="View & reading"]')).not.toBeNull();
	});

	it("picks up spend that landed without a transcript entry", async () => {
		let reads = 0;
		getSessionStats.mockImplementation(async () => ({
			type: "response" as const,
			command: "get_session_stats" as const,
			success: true as const,
			data: {
				sessionId: "session-1",
				userMessages: 1,
				assistantMessages: 1,
				toolCalls: 1,
				toolResults: 1,
				totalMessages: 3,
				tokens: { input: 100, output: 1_100, reasoning: 0, cacheRead: 200, cacheWrite: 100, total: 1_500 },
				premiumRequests: 0,
				cost: reads++ === 0 ? 0.1 : 0.25,
			},
		}));
		// Mid-run: the transcript stops growing while subagents keep billing, so
		// only the snapshot pulse can move the figure.
		useSessionStore.setState({
			status: "ready",
			sessionId: "session-1",
			cwd: "/tmp/project",
			isStreaming: true,
		});
		await mount();
		await act(async () => Promise.resolve());
		const statusDot = container.querySelectorAll(".omp-signal-light")[0] as unknown as HTMLElement | undefined;
		expect(statusDot?.getAttribute("title")).toContain("$0.1");

		await act(async () => {
			useSessionStore.setState(state => ({ statsPulse: state.statsPulse + 1 }));
		});
		await act(async () => Promise.resolve());
		expect(statusDot?.getAttribute("title")).toContain("$0.25");
		expect(getSessionStats).toHaveBeenCalledTimes(2);
	});

	it("claims the Escape that cancels a rename, so the same keystroke cannot abort the turn", async () => {
		useSessionStore.setState({
			status: "ready",
			sessionId: "session-1",
			cwd: "/tmp/project",
			sessionName: "demo-run",
		});
		await mount();
		await act(async () => Promise.resolve());

		const actions = container.querySelectorAll("button").find(b => b.title === "Session actions");
		expect(actions).toBeDefined();
		// linkedom ships no HTMLInputElement.select(); the field autofocuses through it.
		const proto = HTMLElement.prototype as unknown as { select: () => void };
		proto.select = () => {};
		try {
			await act(async () => actions?.click());
			const renameItem = Array.from(document.querySelectorAll("[data-menu-item]")).find(item =>
				item.textContent?.includes("Rename session"),
			) as unknown as TestButton | undefined;
			expect(renameItem).toBeDefined();
			await act(async () => renameItem?.click());
			const input = document.querySelector("input") as unknown as { dispatchEvent: (event: Event) => boolean };
			expect(input).toBeTruthy();

			const escapeKey = new Event("keydown", { bubbles: true, cancelable: true });
			Object.defineProperty(escapeKey, "key", { value: "Escape" });
			// App.tsx aborts the active turn on any Escape nobody prevented.
			let claimed = true;
			await act(async () => {
				claimed = !input.dispatchEvent(escapeKey);
			});
			expect(claimed).toBe(true);
			expect(document.querySelector("input")).toBeNull();
		} finally {
			delete (HTMLElement.prototype as unknown as { select?: () => void }).select;
		}
	});

	it("shows no usage figures for a session that has not spent anything yet", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "", cwd: "/tmp/project" });
		await mount();

		const statusDot = container.querySelectorAll(".omp-signal-light")[0] as unknown as HTMLElement | undefined;
		expect(statusDot?.getAttribute("title")).not.toContain("$0.0000");
		const actions = container.querySelectorAll("button").find(button => button.title === "Session actions");
		await act(async () => actions?.click());
		const items = Array.from(document.querySelectorAll("[data-menu-item]"));
		expect(items.some(item => item.textContent?.includes("$0.0000"))).toBe(false);
	});

	it("keeps Rename session clean and single-line inside the overflow menu", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "session-1", cwd: "/tmp/project" });
		await mount();
		await act(async () => {});

		const actions = container.querySelectorAll("button").find(button => button.title === "Session actions");
		await act(async () => actions?.click());
		const renameItem = Array.from(document.querySelectorAll("[data-menu-item]")).find(item =>
			item.textContent?.includes("Rename session"),
		);
		expect(renameItem?.textContent?.trim()).toBe("Rename session");
	});

	it("opens the sidebar toggle, command center, and session actions from visible toolbar buttons", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "session-1", cwd: "/tmp/project" });
		await mount();

		// The sidebar owns its collapse toggle and Command Center entry while it is shown.
		expect(container.querySelectorAll("button").find(button => button.title === "Toggle sidebar")).toBeUndefined();
		expect(container.querySelectorAll("button").find(button => button.title === "Commands")).toBeUndefined();
		await act(async () => useUiStore.setState({ sidebarVisible: false }));
		const buttons = container.querySelectorAll("button");
		expect(buttons.find(button => button.title === "Toggle sidebar")).toBeDefined();
		const commands = buttons.find(button => button.title === "Commands");
		expect(commands).toBeDefined();
		await act(async () => commands?.click());
		expect(useUiStore.getState().commandPaletteOpen).toBe(true);
		useUiStore.getState().closeCommandPalette();

		const actions = buttons.find(button => button.title === "Session actions");
		expect(actions).toBeDefined();
		await act(async () => actions?.click());
		const branchItem = Array.from(document.querySelectorAll("[data-menu-item]")).find(item =>
			item.textContent?.includes("Branch"),
		) as unknown as TestButton | undefined;
		expect(branchItem).toBeDefined();
		await act(async () => branchItem?.click());
		expect(useUiStore.getState().branchPickerOpen).toBe(true);
		useUiStore.setState({ sidebarVisible: true });
	});

	it("toggles the session actions menu closed when clicking its trigger again", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "session-1", cwd: "/tmp/project" });
		await mount();

		const actions = container.querySelectorAll("button").find(button => button.title === "Session actions");
		expect(actions).toBeDefined();
		await act(async () => actions?.click());
		expect(document.querySelector('[role="menu"]')).not.toBeNull();

		// Simulate real browser sequence: pointerdown on trigger followed by click on trigger.
		await act(async () => {
			(actions as unknown as HTMLElement).dispatchEvent(new Event("pointerdown", { bubbles: true }));
			actions?.click();
		});
		expect(document.querySelector('[role="menu"]')).toBeNull();
	});

	it("submits session rename only once when Enter is followed by blur", async () => {
		useSessionStore.setState({
			status: "ready",
			sessionId: "session-1",
			cwd: "/tmp/project",
			sessionName: "old-name",
		});
		await mount();

		const actions = container.querySelectorAll("button").find(button => button.title === "Session actions");
		const proto = HTMLElement.prototype as unknown as { select: () => void };
		proto.select = () => {};
		try {
			await act(async () => actions?.click());
			const renameItem = Array.from(document.querySelectorAll("[data-menu-item]")).find(item =>
				item.textContent?.includes("Rename session"),
			) as unknown as TestButton | undefined;
			await act(async () => renameItem?.click());
			const input = document.querySelector("input") as unknown as HTMLInputElement;
			expect(input).toBeTruthy();
			await act(async () => {
				input.value = "new-name";
				const propsKey = Object.getOwnPropertyNames(input).find(key => key.startsWith("__reactProps$"));
				const props = propsKey
					? (input as unknown as Record<string, Record<string, unknown>>)[propsKey]
					: undefined;
				(props?.onChange as ((event: { target: HTMLInputElement }) => void) | undefined)?.({ target: input });
			});
			await act(async () => {
				const enterKey = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" });
				input.dispatchEvent(enterKey);
				const propsKey = Object.getOwnPropertyNames(input).find(key => key.startsWith("__reactProps$"));
				const props = propsKey
					? (input as unknown as Record<string, Record<string, unknown>>)[propsKey]
					: undefined;
				(props?.onBlur as (() => void) | undefined)?.();
			});
			expect(setSessionName).toHaveBeenCalledTimes(1);
			expect(setSessionName).toHaveBeenCalledWith("new-name");
		} finally {
			delete (HTMLElement.prototype as unknown as { select?: () => void }).select;
		}
	});

	it("separates the panel toggle from the uncommitted-files review badge when dirty", async () => {
		getGitChanges.mockResolvedValue({
			type: "response",
			command: "get_git_changes",
			success: true,
			data: { isRepo: true, files: [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }] },
		});
		useSessionStore.setState({ status: "ready", sessionId: "session-1", cwd: "/tmp/project" });
		useUiStore.setState({ panelVisible: false, panelTab: "terminal", diffScope: "current" });
		await mount();
		await act(async () => Promise.resolve());
		await act(async () => Promise.resolve());

		const buttons = container.querySelectorAll("button");
		const panelToggle = buttons.find(button => button.title === "Review changes and files");
		const changesBadge = buttons.find(button => button.title === "3 uncommitted files — review");
		expect(panelToggle).toBeDefined();
		expect(changesBadge).toBeDefined();

		// Clicking the panel toggle preserves the user's last drawer tab (Terminal).
		await act(async () => panelToggle?.click());
		expect(useUiStore.getState()).toMatchObject({ panelVisible: true, panelTab: "terminal" });

		// Clicking the numeric count badge always jumps straight to Changes → Working tree.
		await act(async () => changesBadge?.click());
		expect(useUiStore.getState()).toMatchObject({
			panelVisible: true,
			panelTab: "diff",
			diffScope: "repository",
		});
	});
});
