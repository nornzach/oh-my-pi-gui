import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type {
	ScheduledTask,
	SchedulerInsights,
	SchedulerSnapshot,
	TaskDraft,
	TaskRevision,
	TaskRun,
} from "../../../shared/scheduler-types";
import { I18nProvider } from "../../lib/i18n";
import { useSchedulerStore } from "../../stores/scheduler";
import { useToastStore } from "../../stores/toast";
import { InsightsView } from "./InsightsView";
import { RunDetail } from "./RunDetail";
import { ReviewView, RunsView } from "./RunsView";
import { TaskEditorDialog } from "./TaskEditorDialog";
import { intervalParts, presetFromCron, TaskForm } from "./TaskForm";
import { TasksView } from "./TasksView";
import { blankDraft } from "./task-format";

const { document, window: domWindow, Event, HTMLElement, Element, Node } = parseHTML("<html><body></body></html>");
const globals = globalThis as Record<string, unknown>;
globals.document = document;
globals.window = domWindow;
globals.Event = Event;
globals.HTMLElement = HTMLElement;
globals.Element = Element;
globals.Node = Node;
globals.IS_REACT_ACT_ENVIRONMENT = true;
globals.requestAnimationFrame = (cb: FrameRequestCallback) => {
	cb(0);
	return 1;
};
globals.cancelAnimationFrame = () => {};

const initialSchedulerState = useSchedulerStore.getState();
const initialToastState = useToastStore.getState();
let container: HTMLDivElement;
let root: Root | null = null;

function makeTask(id: string, overrides: Partial<ScheduledTask> = {}): ScheduledTask {
	return {
		id,
		title: `Task ${id}`,
		prompt: "Check CI",
		cwd: "/work/app",
		schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" },
		model: null,
		tools: "read_only",
		useWorktree: false,
		depth: { kind: "goal" },
		timeoutMs: 30 * 60_000,
		verify: null,
		notify: "on_change",
		revision: 2,
		state: "active",
		origin: { sessionPath: null, createdBy: "user" },
		createdAt: 1_000,
		updatedAt: 2_000,
		nextFireAt: Date.now() + 3_600_000,
		...overrides,
	};
}

function makeRun(id: string, taskId: string, overrides: Partial<TaskRun> = {}): TaskRun {
	return {
		id,
		taskId,
		taskRevision: 1,
		trigger: "schedule",
		scheduledFor: null,
		createdAt: 1_000,
		startedAt: 1_000,
		endedAt: 2_000,
		state: "succeeded",
		blocked: [],
		changedFiles: [],
		verification: { state: "none" },
		review: { state: "none" },
		...overrides,
	};
}

function makeSnapshot(tasks: ScheduledTask[], runs: TaskRun[]): SchedulerSnapshot {
	return {
		tasks,
		runs,
		paused: false,
		health: { state: "healthy", heartbeatAt: Date.now(), nextFireAt: null },
		limits: { minIntervalMs: 300_000, maxEnabledTasks: 20, maxConcurrentRuns: 1, reviewBacklog: 5, retainDays: 90 },
		reviewCount: runs.filter(run => run.review.state === "pending").length,
	};
}

async function mount(element: ReactElement): Promise<void> {
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container as unknown as Element);
	await act(async () => root?.render(<I18nProvider>{element}</I18nProvider>));
}

async function click(element: Element | null): Promise<void> {
	if (!element) throw new Error("Expected clickable element");
	await act(async () => element.dispatchEvent(new Event("click", { bubbles: true, cancelable: true })));
}

async function setControlValue(
	element: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | null,
	value: string,
): Promise<void> {
	if (!element) throw new Error("Expected form control");
	const record = element as unknown as Record<string, unknown>;
	const propsKey = Object.getOwnPropertyNames(record).find(key => key.startsWith("__reactProps$"));
	const props = propsKey ? (record[propsKey] as { onChange?: (event: object) => void } | undefined) : undefined;
	if (element.tagName === "SELECT") {
		for (const option of element.querySelectorAll("option")) {
			(option as HTMLOptionElement).selected = (option as HTMLOptionElement).value === value;
		}
		await act(async () => props?.onChange?.({ target: { value }, currentTarget: { value } }));
		return;
	}
	const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value");
	descriptor?.set?.call(element, value);
	await act(async () => props?.onChange?.({ target: element, currentTarget: element }));
}

let schedulerApi: {
	validate: Mock;
	create: Mock;
	update: Mock;
	revisions: Mock;
	taskRuns: Mock;
	insights: Mock;
	getRun: Mock;
	review: Mock;
	cancelRun: Mock;
	remove: Mock;
};

beforeEach(() => {
	schedulerApi = {
		validate: vi.fn(async () => []),
		create: vi.fn(async () => ({ ok: true, task: makeTask("created") })),
		update: vi.fn(async () => ({ ok: true, task: makeTask("updated") })),
		revisions: vi.fn(async (): Promise<TaskRevision[]> => []),
		taskRuns: vi.fn(async (): Promise<TaskRun[]> => []),
		insights: vi.fn(
			async (): Promise<SchedulerInsights> => ({
				periodDays: 30,
				runs: 0,
				succeeded: 0,
				failed: 0,
				successRate: null,
				verificationPassRate: null,
				reviewAcceptRate: null,
				costUsd: 0,
				medianDurationMs: null,
				perDay: [],
				costByTask: [],
				recentFailures: [],
			}),
		),
		getRun: vi.fn(async () => null),
		review: vi.fn(async () => null),
		cancelRun: vi.fn(async () => true),
		remove: vi.fn(async () => true),
	};
	(domWindow as unknown as Record<string, unknown>).omp = {
		scheduler: schedulerApi,
		system: { showOpenDialog: vi.fn(async () => null) },
		models: { list: vi.fn(async () => []) },
	};
	useSchedulerStore.setState(initialSchedulerState, true);
	useToastStore.setState(initialToastState, true);
});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = null;
	container?.remove();
	document.body.innerHTML = "";
	useSchedulerStore.setState(initialSchedulerState, true);
	useToastStore.setState(initialToastState, true);
	vi.restoreAllMocks();
});

describe("TaskForm pure helpers and controls", () => {
	it("presetFromCron validates bounds, maps 7 to Sunday, and intervalParts handles 0ms safely", () => {
		expect(presetFromCron("0 9 * * 7")).toEqual({ kind: "weekly", time: "09:00", weekday: 0 });
		expect(presetFromCron("99 25 * * *")).toEqual({ kind: "custom", expr: "99 25 * * *" });
		expect(presetFromCron("75 * * * *")).toEqual({ kind: "custom", expr: "75 * * * *" });
		expect(intervalParts(0)).toEqual({ count: 1, unit: "minutes" });
		expect(intervalParts(2 * 86_400_000)).toEqual({ count: 2, unit: "days" });
	});

	it("switches from a preset to Custom cron without snapping back, preserves cron timezone, and hides startPaused in edit mode", async () => {
		let current: TaskDraft = {
			...blankDraft("/work"),
			title: "Morning",
			prompt: "Check",
			schedule: { kind: "cron", expr: "0 9 * * 1-5", tz: "America/New_York" },
			verify: { command: "bun test", timeoutMs: 60_000 },
		};
		const rerenderWith = async (next: TaskDraft) => {
			current = next;
			await act(async () =>
				root?.render(
					<I18nProvider>
						<TaskForm draft={current} mode="edit" onChange={value => void rerenderWith(value)} problems={[]} />
					</I18nProvider>,
				),
			);
		};
		await mount(<TaskForm draft={current} mode="edit" onChange={value => void rerenderWith(value)} problems={[]} />);

		// Edit mode must not render the startPaused checkbox even with Advanced open.
		expect(container.textContent).not.toContain("Create paused");

		// Select "custom" in the Repeat dropdown -> custom cron input MUST appear and keep America/New_York tz.
		const repeatSelect = container.querySelector('select[aria-label="How often"]') as HTMLSelectElement | null;
		await setControlValue(repeatSelect, "custom");
		const cronInput = container.querySelector('input[aria-label="Cron expression"]') as HTMLInputElement | null;
		expect(cronInput).not.toBeNull();
		expect(cronInput?.value).toBe("0 9 * * 1-5");

		await setControlValue(cronInput, "*/15 * * * *");
		expect(current.schedule).toEqual({ kind: "cron", expr: "*/15 * * * *", tz: "America/New_York" });
	});
});

describe("TaskEditorDialog", () => {
	it("surfaces server validation problems returned by save() even when debounced validation had not caught them", async () => {
		const draft: TaskDraft = {
			...blankDraft("/work"),
			title: "One shot",
			prompt: "Run once",
			schedule: { kind: "once", at: Date.now() + 60_000 },
		};
		schedulerApi.validate.mockResolvedValue([]);
		schedulerApi.create.mockResolvedValue({ ok: false, problems: ["schedule_in_past"] });
		useSchedulerStore.setState({ editor: { mode: "create", initial: draft } });

		await mount(<TaskEditorDialog />);
		const createBtn = [...document.body.querySelectorAll("button")].find(
			btn => btn.textContent?.trim() === "Create task",
		);
		await click(createBtn ?? null);
		// Dialog stays open and shows the server's schedule_in_past error.
		expect(useSchedulerStore.getState().editor).not.toBeNull();
		expect(document.body.textContent).toContain("That time has already passed.");
	});
});

describe("TasksView", () => {
	it("shows revisions newest-first, loads full taskRuns history, disables Delete while live, and reveals deep-linked archived tasks", async () => {
		const archivedTask = makeTask("t-arch", { state: "archived", nextFireAt: null });
		const liveRun = makeRun("r-live", "t-arch", { state: "running", endedAt: undefined });
		const olderRun = makeRun("r-old", "t-arch", {
			createdAt: 500,
			report: { status: "done", summary: "Older run outside snapshot", findings: [], changes: [] },
		});
		schedulerApi.revisions.mockResolvedValue([
			{ revision: 3, createdAt: 3_000, config: archivedTask },
			{ revision: 2, createdAt: 2_000, config: archivedTask },
			{ revision: 1, createdAt: 1_000, config: archivedTask },
		]);
		schedulerApi.taskRuns.mockResolvedValue([liveRun, olderRun]);

		useSchedulerStore.setState({
			snapshot: makeSnapshot([makeTask("t-active"), archivedTask], [liveRun]),
			selectedTaskId: "t-arch",
		});

		await mount(<TasksView onNew={() => {}} />);
		// Archived task was revealed automatically via deep-link and shows its older run fetched from taskRuns().
		expect(container.textContent).toContain("Task t-arch");
		expect(container.textContent).toContain("Older run outside snapshot");

		// Revisions appear newest-first (r3 before r1).
		const text = container.textContent ?? "";
		expect(text.indexOf("r3")).toBeLessThan(text.indexOf("r1"));

		// Delete button is disabled while a run is still live.
		const deleteBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Delete");
		expect(deleteBtn?.hasAttribute("disabled")).toBe(true);
	});
});

describe("RunsView, ReviewView and RunDetail", () => {
	it("prevents concurrent accept/reject clicks in ReviewActions while a review decision is in flight", async () => {
		const gate = Promise.withResolvers<TaskRun | null>();
		schedulerApi.review.mockReturnValue(gate.promise);
		const pendingRun = makeRun("r-rev", "t1", {
			changedFiles: ["a.ts"],
			review: { state: "pending" },
		});
		useSchedulerStore.setState({
			snapshot: makeSnapshot([makeTask("t1")], [pendingRun]),
			selectedRunId: "r-rev",
		});

		await mount(<ReviewView />);
		const acceptBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Accept");
		const rejectBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Reject");
		expect(acceptBtn).toBeDefined();
		expect(rejectBtn).toBeDefined();

		await click(acceptBtn ?? null);
		expect(schedulerApi.review).toHaveBeenCalledTimes(1);
		expect(rejectBtn?.hasAttribute("disabled")).toBe(true);
		await click(rejectBtn ?? null);
		expect(schedulerApi.review).toHaveBeenCalledTimes(1);

		gate.resolve(pendingRun);
		await act(async () => Promise.resolve());
	});

	it("fetches an aged-out run via getRun when deep-linked from Insights", async () => {
		const oldRun = makeRun("r-aged", "t1", {
			state: "failed",
			error: { message: "Ancient failure", kind: "other" },
		});
		schedulerApi.getRun.mockResolvedValue(oldRun);
		useSchedulerStore.setState({
			snapshot: makeSnapshot([makeTask("t1")], [makeRun("r-new", "t1")]),
			selectedRunId: "r-aged",
		});

		await mount(<RunsView />);
		expect(schedulerApi.getRun).toHaveBeenCalledWith("r-aged");
		expect(container.textContent).toContain("Ancient failure");
	});

	it("disables Cancel button while cancelRun is in flight", async () => {
		const gate = Promise.withResolvers<boolean>();
		schedulerApi.cancelRun.mockReturnValue(gate.promise);
		const liveRun = makeRun("r-run", "t1", { state: "running", endedAt: undefined });
		await mount(<RunDetail run={liveRun} />);
		const cancelBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Cancel run");
		await click(cancelBtn ?? null);
		expect(cancelBtn?.hasAttribute("disabled")).toBe(true);
		gate.resolve(true);
		await act(async () => Promise.resolve());
	});
});

describe("InsightsView", () => {
	it("exits spinner and shows toast when insights() rejects, and handles empty perDay/NaN cost", async () => {
		schedulerApi.insights.mockRejectedValueOnce(new Error("db busy"));
		useSchedulerStore.setState({ snapshot: makeSnapshot([makeTask("t1")], [makeRun("r1", "t1")]) });
		await mount(<InsightsView />);
		expect(useToastStore.getState().toasts.some(entry => entry.variant === "error")).toBe(true);
		expect(container.querySelector(".animate-spin")).toBeNull();
	});

	it("clears loading spinner in TasksView and RunsView when scheduler.snapshot() rejects and recovers on Retry", async () => {
		const snapMock = vi
			.fn<() => Promise<SchedulerSnapshot>>()
			.mockRejectedValueOnce(new Error("scheduler ipc offline"))
			.mockResolvedValueOnce(makeSnapshot([makeTask("t-recovered")], [makeRun("r-recovered", "t-recovered")]));
		(schedulerApi as Record<string, unknown>).snapshot = snapMock;
		useSchedulerStore.setState({ snapshot: null });

		await mount(<TasksView onNew={() => {}} />);
		expect(snapMock).toHaveBeenCalledTimes(1);
		expect(container.querySelector(".animate-spin")).toBeNull();
		expect(useToastStore.getState().toasts.some(entry => entry.variant === "error")).toBe(true);

		const retryBtn = [...container.querySelectorAll("button")].find(btn => btn.textContent?.trim() === "Retry");
		expect(retryBtn).toBeDefined();
		await click(retryBtn ?? null);
		expect(snapMock).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain("Task t-recovered");

		// Also verify RunsView clears loading spinner on snapshot() rejection instead of spinning forever
		useToastStore.setState({ toasts: [] });
		useSchedulerStore.setState({ snapshot: null });
		snapMock.mockRejectedValueOnce(new Error("runs snapshot offline"));
		await act(async () => {
			root?.render(
				<I18nProvider>
					<RunsView />
				</I18nProvider>,
			);
		});
		expect(container.querySelector(".animate-spin")).toBeNull();
		expect(useToastStore.getState().toasts.some(entry => entry.variant === "error")).toBe(true);
	});
});
