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
(
	window as unknown as {
		omp: {
			sessions: typeof sessions;
			events: typeof events;
			rpc: { getSessionStats: typeof getSessionStats; setSessionName: typeof setSessionName };
		};
	}
).omp = { sessions, events, rpc: { getSessionStats, setSessionName } };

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
	getSessionStats.mockRestore();
	vi.clearAllMocks();
});

describe("TitleBar", () => {
	it("shows authoritative session usage and merged execution wall time", async () => {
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

		// One readout of the figures that carry information; the exact cost and
		// the cache rate are in its tooltip.
		const metrics = container.querySelectorAll(".omp-session-metrics")[0] as unknown as HTMLElement | undefined;
		expect(metrics?.textContent).toBe("1.5k tokens·$0.123·5.0s");
		expect(metrics?.getAttribute("title")).toContain("$0.1234");
		expect(metrics?.getAttribute("title")).toContain("50%");
		expect(container.querySelectorAll(".omp-signal-light")).toHaveLength(1);
		expect(container.querySelectorAll(".omp-signal-light--active")).toHaveLength(0);
		expect(getSessionStats).toHaveBeenCalledTimes(1);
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
		expect(container.textContent).toContain("$0.1");

		await act(async () => {
			useSessionStore.setState(state => ({ statsPulse: state.statsPulse + 1 }));
		});
		await act(async () => Promise.resolve());
		expect(container.textContent).toContain("$0.25");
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

		const rename = (container.querySelectorAll("button") as unknown as TestButton[]).find(
			b => b.title === "Rename session",
		);
		expect(rename).toBeDefined();
		// linkedom ships no HTMLInputElement.select(); the field autofocuses through it.
		const proto = HTMLElement.prototype as unknown as { select: () => void };
		proto.select = () => {};
		try {
			await act(async () => rename?.click());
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
			expect(container.textContent).toContain("demo-run");
		} finally {
			delete (HTMLElement.prototype as unknown as { select?: () => void }).select;
		}
	});

	it("shows no usage figures for a session that has not spent anything yet", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "", cwd: "/tmp/project" });
		await mount();

		expect(container.querySelectorAll(".omp-session-metrics")).toHaveLength(0);
		expect(container.textContent).not.toContain("$0.0000");
	});

	it("titles an untitled session by its first prompt, like the tab strip", async () => {
		sessions.list.mockImplementation(async () => [
			{
				path: "/tmp/sessions/session-1.jsonl",
				id: "session-1",
				title: null,
				cwd: "/tmp/project",
				created: "2026-10-01T00:00:00Z",
				modified: "2026-10-01T00:00:00Z",
				messageCount: 2,
				size: 10,
				status: "complete",
				firstMessage: "Review the README",
			} as never,
		]);
		useSessionStore.setState({ status: "ready", sessionId: "session-1", cwd: "/tmp/project" });
		await mount();
		await act(async () => {});

		expect(container.textContent).toContain("Review the README");
		expect(container.textContent).not.toContain("New session");
	});

	it("opens the command center and session actions from visible toolbar buttons", async () => {
		useSessionStore.setState({ status: "ready", sessionId: "session-1", cwd: "/tmp/project" });
		await mount();

		// The sidebar owns the labelled Command Center entry while it is shown.
		expect(container.querySelectorAll("button").find(button => button.title === "Commands")).toBeUndefined();
		await act(async () => useUiStore.setState({ sidebarVisible: false }));
		const buttons = container.querySelectorAll("button");
		const commands = buttons.find(button => button.title === "Commands");
		expect(commands).toBeDefined();
		await act(async () => commands?.click());
		expect(useUiStore.getState().commandPaletteOpen).toBe(true);
		useUiStore.getState().closeCommandPalette();

		const actions = buttons.find(button => button.title === "Session actions");
		expect(actions).toBeDefined();
		await act(async () => actions?.click());
		const importItem = Array.from(document.querySelectorAll("[data-menu-item]")).find(item =>
			item.textContent?.includes("Import External Session"),
		) as unknown as TestButton | undefined;
		expect(importItem).toBeDefined();
		await act(async () => importItem?.click());
		expect(useUiStore.getState().importDialogOpen).toBe(true);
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

		const rename = container.querySelectorAll("button").find(button => button.title === "Rename session");
		const proto = HTMLElement.prototype as unknown as { select: () => void };
		proto.select = () => {};
		try {
			await act(async () => rename?.click());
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
});
