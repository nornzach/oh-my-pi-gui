import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider, translate } from "../../../lib/i18n";
import { useExtensionUiStore } from "../../../stores/extension-ui";
import { useModelStore } from "../../../stores/model";
import { useSessionStore } from "../../../stores/session";
import { useSubagentsStore } from "../../../stores/subagents";
import { useTabsStore } from "../../../stores/tabs";
import { todoHistoryFromMessages, useTodoStore } from "../../../stores/todo";
import { useUiStore } from "../../../stores/ui";
import { FloatingActivity } from "./WorkspaceDock";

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

let container: HTMLElement;
let root: Root;

async function mountFloating(): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(
			<I18nProvider>
				<FloatingActivity />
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
	useModelStore.getState().reset();
	useTodoStore.getState().reset();
	useSubagentsStore.getState().reset();
	useExtensionUiStore.getState().clearAll();
	useTabsStore.getState().reset();
	useUiStore.setState({ panelVisible: false });
});

describe("FloatingActivity", () => {
	it("stays hidden when idle even with session cwd, model, name, and archived todo history", async () => {
		useSessionStore.setState({ cwd: "/work/project", sessionName: "Idle session", sessionId: "s1" });
		useModelStore.setState({
			model: { id: "claude-sonnet-4", provider: "anthropic", name: "Claude Sonnet 4" },
		});
		useTodoStore.getState().seedHistory(
			todoHistoryFromMessages([
				{
					role: "toolResult",
					toolCallId: "saved-todos",
					toolName: "todo",
					content: [],
					details: {
						phases: [{ name: "Done", tasks: [{ content: "Old completed task", status: "completed" }] }],
					},
				},
			]),
		);

		await mountFloating();
		expect(container.querySelector("aside.omp-activity-rail")).toBeNull();
	});

	it("renders active tasks without the duplicate Workspace folder/model section", async () => {
		useSessionStore.setState({ cwd: "/work/project", sessionName: "Feature work", sessionId: "s1" });
		useModelStore.setState({
			model: { id: "claude-sonnet-4", provider: "anthropic", name: "Claude Sonnet 4" },
		});
		useTodoStore.getState().setPhases([
			{
				name: "Build",
				tasks: [
					{ content: "Polish dock", status: "in_progress" },
					{ content: "Verify tests", status: "pending" },
				],
			},
		]);

		await mountFloating();

		const rail = container.querySelector("aside.omp-activity-rail");
		expect(rail).not.toBeNull();
		expect(rail?.textContent).toContain("Polish dock");
		expect(rail?.textContent).toContain("Verify tests");
		expect(rail?.textContent).not.toContain(translate("overview.workspace.title"));
		expect(rail?.textContent).not.toContain("Claude Sonnet 4");
		expect(rail?.textContent).not.toContain("project");
	});

	it("hides when the workspace panel is open and restricts chat tabs to extension activity", async () => {
		useTabsStore.setState({
			tabs: [{ id: "chat-1", cwd: "/work", status: "ready", kind: "chat", unreadDone: false }],
			activeTabId: "chat-1",
		});
		useTodoStore.getState().setPhases([{ name: "Active", tasks: [{ content: "Task", status: "in_progress" }] }]);

		await mountFloating();
		expect(container.querySelector("aside.omp-activity-rail")).toBeNull();

		await act(async () => {
			useExtensionUiStore.setState({ statusWidgets: { ext: "Active widget" } });
		});
		expect(container.querySelector("aside.omp-activity-rail")).not.toBeNull();

		await act(async () => {
			useUiStore.setState({ panelVisible: true });
		});
		expect(container.querySelector("aside.omp-activity-rail")).toBeNull();
	});
});
