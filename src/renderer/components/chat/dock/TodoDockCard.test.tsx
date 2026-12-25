import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, describe, expect, it, type Mock, vi } from "vitest";
import type { RpcResponse } from "../../../../shared/rpc-types";
import { I18nProvider, translate } from "../../../lib/i18n";
import { useToastStore } from "../../../stores/toast";
import { todoHistoryFromMessages, useTodoStore } from "../../../stores/todo";
import { useUiStore } from "../../../stores/ui";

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
// The status menu clamps itself to the viewport, which linkedom does not model.
Object.assign(window as unknown as Record<string, unknown>, { innerWidth: 1280, innerHeight: 900 });

const setTodos: Mock<() => Promise<RpcResponse>> = vi.fn(async () => ({
	type: "response",
	command: "set_todos",
	success: true,
	data: {},
}));
(window as unknown as { omp: { rpc: { setTodos: typeof setTodos } } }).omp = { rpc: { setTodos } };

const { createRoot } = await import("react-dom/client");
const { TodoDockCard } = await import("./TodoDockCard");
const { FloatingActivity, WorkspaceDock } = await import("./WorkspaceDock");
const { WorkspaceDockFocusProvider } = await import("./WorkspaceDockFocus");

let container: HTMLElement;
let root: Root;

async function mount(element: ReactElement = <TodoDockCard />): Promise<void> {
	container = document.createElement("div") as unknown as HTMLElement;
	document.body.appendChild(container as never);
	root = createRoot(container as unknown as Element);
	await act(async () => {
		root.render(<I18nProvider>{element}</I18nProvider>);
	});
}

function statusCycleButton(): { click(): void; dispatchEvent(event: Event): void } {
	const cycle = [...container.querySelectorAll("button")].find(button =>
		button.getAttribute("aria-label")?.startsWith("Status:"),
	) as unknown as { click(): void; dispatchEvent(event: Event): void } | undefined;
	if (!cycle) throw new Error("status cycle control missing");
	return cycle;
}

afterEach(async () => {
	await act(async () => root?.unmount());
	container?.remove();
	setTodos.mockClear();
	useToastStore.setState({ toasts: [] });
	useTodoStore.getState().reset();
	useUiStore.setState({ dockCollapsed: {}, dockFocus: null });
});

describe("TodoDockCard", () => {
	it("renders a single phase as a flat compact task list with live counts", async () => {
		useTodoStore.getState().setPhases([
			{
				name: "Implementation",
				tasks: [
					{ content: "Refine compact renderer", status: "in_progress" },
					{ content: "Run visual QA", status: "pending" },
				],
			},
		]);
		await mount();

		expect(container.textContent).toContain("Tasks1 running · 1 pending");
		expect(container.textContent).toContain("Refine compact renderer");
		expect(container.textContent).toContain("Run visual QA");
		expect(container.textContent).not.toContain("Implementation");
	});

	it("collapses when the task header row is clicked", async () => {
		useTodoStore.getState().setPhases([
			{
				name: "Compatibility",
				tasks: [{ content: "Update model compatibility", status: "completed" }],
			},
		]);
		await mount();

		const header = container.querySelector('section[aria-label="Tasks"] button[aria-label="Collapse"]');
		const title = [...(header?.querySelectorAll("span") ?? [])].find(node => node.textContent === "Tasks");
		await act(async () => {
			title?.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
		});

		expect(container.textContent).not.toContain("Update model compatibility");
		expect(useUiStore.getState().dockCollapsed.todo).toBe(true);
	});

	it("reveals every restored task when view all is clicked", async () => {
		useTodoStore.getState().setPhases([
			{
				name: "Restored",
				tasks: Array.from({ length: 12 }, (_, index) => ({
					content: `Restored task ${index + 1}`,
					status: "completed" as const,
				})),
			},
		]);
		await mount(
			<WorkspaceDockFocusProvider>
				<TodoDockCard />
			</WorkspaceDockFocusProvider>,
		);

		expect(container.querySelector('[title="Restored task 1"]')).toBeNull();
		const viewAll = [...container.querySelectorAll("button")].find(button =>
			button.textContent?.includes("View all 12 todos"),
		);
		await act(async () => {
			(viewAll as unknown as { click: () => void }).click();
		});

		expect(container.querySelector('[title="Restored task 1"]')).not.toBeNull();
		expect(container.querySelector('[title="Restored task 12"]')).not.toBeNull();
	});

	it("leaves scrolling to the surrounding transcript", async () => {
		useTodoStore
			.getState()
			.setPhases([{ name: "Live", tasks: [{ content: "Visible task", status: "in_progress" }] }]);
		await mount(<WorkspaceDock />);

		const dock = container.querySelector('[data-testid="workspace-dock"]');
		expect(dock).not.toBeNull();
		const className = dock?.getAttribute("class") ?? "";
		expect(className).not.toContain("overflow-y-auto");
		expect(className).not.toContain("max-h-");
	});

	it("offers completed tasks replayed from the transcript even when Core has cleared the current list", async () => {
		useTodoStore.getState().seedHistory(
			todoHistoryFromMessages([
				{
					role: "toolResult",
					toolCallId: "saved-todos",
					toolName: "todo",
					content: [],
					details: {
						phases: [{ name: "Review", tasks: [{ content: "Saved review task", status: "completed" }] }],
					},
				},
			]),
		);
		await mount(
			<>
				<FloatingActivity />
				<WorkspaceDock />
			</>,
		);

		expect(container.querySelector("aside button")?.getAttribute("aria-label")).toContain("1/1 done");
		expect(container.querySelector("details")?.textContent).toContain("Saved review task");
	});

	it("renders every task in the focused card without a separate scroll viewport", async () => {
		useTodoStore.getState().setPhases([
			{
				name: "Live",
				tasks: Array.from({ length: 30 }, (_, index) => ({
					content: `Task ${index + 1}`,
					status: "completed" as const,
				})),
			},
		]);
		await mount(<WorkspaceDock />);

		const viewAll = [...container.querySelectorAll("button")].find(button =>
			button.textContent?.includes("View all 30"),
		);
		await act(async () => (viewAll as unknown as { click: () => void }).click());

		const dock = container.querySelector('[data-testid="workspace-dock"]') as unknown as HTMLElement;
		const style = dock?.getAttribute("style") ?? "";
		expect(style).not.toContain("max-height");
		expect(dock.querySelectorAll('[title^="Task "]')).toHaveLength(30);
		const card = container.querySelector("[data-dock-focused]") as unknown as HTMLElement;
		expect(card).not.toBeNull();
		const cardClass = card.getAttribute("class") ?? "";
		expect(cardClass).toContain("shrink-0");
		expect(cardClass).toContain("overflow-clip");
		expect(card.firstElementChild?.getAttribute("class") ?? "").toContain("sticky");
	});

	it("unwinds a status cycle the sidecar refused, even though the store re-normalised it", async () => {
		// The dock writes through setPhases, which clones and re-ids every phase,
		// so the object the optimistic guard must recognise is what landed in the
		// store — not the one the click built. Comparing the wrong identity left
		// a checked-off task looking done while Core never stored it.
		useTodoStore.getState().setPhases([
			{
				name: "Live",
				tasks: [{ content: "Survive a refused write", status: "pending" }],
			},
		]);
		await mount();

		const cycle = [...container.querySelectorAll("button")].find(button =>
			button.getAttribute("aria-label")?.startsWith("Status:"),
		) as unknown as { click: () => void } | undefined;
		if (!cycle) throw new Error("status cycle control missing");
		setTodos.mockResolvedValueOnce({
			type: "response",
			command: "set_todos",
			success: false,
			error: "session is read-only",
		} satisfies RpcResponse);

		await act(async () => cycle.click());
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
		});

		expect(setTodos).toHaveBeenCalledWith([
			{ name: "Live", tasks: [{ content: "Survive a refused write", status: "in_progress" }] },
		]);
		expect(useTodoStore.getState().phases[0]?.tasks[0]?.status).toBe("pending");
		expect(container.textContent).toContain("Survive a refused write");
		expect(useToastStore.getState().toasts).toContainEqual(
			expect.objectContaining({
				variant: "error",
				title: translate("todoPanel.updateFailed"),
				message: "session is read-only",
			}),
		);
	});

	it("keeps an accepted status cycle", async () => {
		useTodoStore.getState().setPhases([
			{
				name: "Live",
				tasks: [{ content: "Confirm a stored write", status: "pending" }],
			},
		]);
		await mount();

		const cycle = [...container.querySelectorAll("button")].find(button =>
			button.getAttribute("aria-label")?.startsWith("Status:"),
		) as unknown as { click: () => void } | undefined;
		if (!cycle) throw new Error("status cycle control missing");

		await act(async () => cycle.click());
		await act(async () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 0);
			await promise;
		});

		expect(useTodoStore.getState().phases[0]?.tasks[0]?.status).toBe("in_progress");
		expect(useToastStore.getState().toasts).toEqual([]);
	});

	it("cycles a finished task back to pending, not on to a verdict", async () => {
		// Abandoned is a verdict set from the row menu; one click on a finished
		// task must not reach it.
		useTodoStore.getState().setPhases([
			{
				name: "Live",
				tasks: [{ content: "Shipped work", status: "completed" }],
			},
		]);
		await mount();

		await act(async () => statusCycleButton().click());

		expect(setTodos).toHaveBeenCalledWith([
			{ name: "Live", tasks: [{ content: "Shipped work", status: "pending" }] },
		]);
		expect(useTodoStore.getState().phases[0]?.tasks[0]?.status).toBe("pending");
	});

	it("marks a task abandoned from the row menu", async () => {
		useTodoStore.getState().setPhases([
			{
				name: "Live",
				tasks: [{ content: "Dropped work", status: "pending" }],
			},
		]);
		await mount();

		const event = Object.assign(new Event("contextmenu", { bubbles: true, cancelable: true }), {
			clientX: 24,
			clientY: 32,
		});
		await act(async () => statusCycleButton().dispatchEvent(event));

		const abandon = [...document.querySelectorAll("button")].find(
			button => button.textContent?.trim() === translate("todoPanel.markAbandoned"),
		) as unknown as { click: () => void } | undefined;
		expect(abandon).toBeDefined();
		await act(async () => abandon?.click());

		expect(setTodos).toHaveBeenCalledWith([
			{ name: "Live", tasks: [{ content: "Dropped work", status: "abandoned" }] },
		]);
	});

	it("does not add a cancelled task when Escape is followed by blur on the Add task input", async () => {
		useTodoStore.getState().setPhases([{ name: "Live", tasks: [{ content: "Existing", status: "pending" }] }]);
		await mount(<TodoDockCard />);

		const addBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.includes("Add task"));
		expect(addBtn).toBeDefined();
		await act(async () => {
			(addBtn as unknown as { click(): void }).click();
		});

		const input = container.querySelector('input[type="text"]');
		expect(input).not.toBeNull();
		const propKey = Object.keys(input!).find(k => k.startsWith("__reactProps$"));
		const props = propKey ? (input as unknown as Record<string, Record<string, (e: unknown) => void>>)[propKey] : {};

		await act(async () => {
			props.onChange?.({ target: { value: "Cancelled draft" } });
		});
		// Re-read React props after state update so onKeyDown/onBlur hold the updated draft.
		const updatedProps = propKey
			? (input as unknown as Record<string, Record<string, (e: unknown) => void>>)[propKey]
			: {};
		await act(async () => {
			updatedProps.onKeyDown?.({
				key: "Escape",
				isComposing: false,
				preventDefault: vi.fn(),
				stopPropagation: vi.fn(),
			});
			updatedProps.onBlur?.({});
		});

		expect(setTodos).not.toHaveBeenCalled();
		expect(useTodoStore.getState().phases[0]?.tasks.map(t => t.content)).toEqual(["Existing"]);
	});

	it("composes same-tick task delete and status toggle without resurrecting the deleted task", async () => {
		useTodoStore.getState().setPhases([
			{
				name: "Live",
				tasks: [
					{ content: "Task A", status: "pending" },
					{ content: "Task B", status: "pending" },
				],
			},
		]);
		await mount(<TodoDockCard />);

		const deleteButtons = [...container.querySelectorAll('button[aria-label="Delete task"]')];
		const statusButtons = [...container.querySelectorAll("button")].filter(button =>
			button.getAttribute("aria-label")?.startsWith("Status:"),
		);
		expect(deleteButtons).toHaveLength(2);
		expect(statusButtons).toHaveLength(2);

		const getOnClick = (el: Element) => {
			const k = Object.keys(el).find(name => name.startsWith("__reactProps$"));
			return k ? (el as unknown as Record<string, { onClick?: () => void }>)[k]?.onClick : undefined;
		};

		await act(async () => {
			getOnClick(deleteButtons[0]!)?.();
			getOnClick(statusButtons[1]!)?.();
		});

		expect(useTodoStore.getState().phases[0]?.tasks.map(t => [t.content, t.status])).toEqual([
			["Task B", "in_progress"],
		]);
	});
});
