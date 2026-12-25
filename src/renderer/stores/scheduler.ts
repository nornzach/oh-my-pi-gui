import { create } from "zustand";
import type {
	RunProgress,
	SchedulerOpenTarget,
	SchedulerSnapshot,
	TaskConfig,
	TaskDraft,
	TaskNotice,
	TaskSaveResult,
} from "../../shared/scheduler-types";
import { describeError } from "../lib/errors";
import { translate } from "../lib/i18n";
import { toast } from "./toast";
import { useUiStore } from "./ui";

/**
 * Scheduled tasks in this window (plan/23 §6): the main-process snapshot,
 * live progress of running runs, and the Tasks window's navigation. Main
 * owns every record; this store only mirrors pushes and forwards the user's
 * actions.
 */

export type TasksView = "tasks" | "runs" | "review" | "insights";

export type TaskEditorState =
	{ mode: "create"; initial: TaskDraft } | { mode: "edit"; taskId: string; initial: TaskDraft };

interface SchedulerStore {
	snapshot: SchedulerSnapshot | null;
	progress: Record<string, RunProgress>;
	/** Finished runs worth a look, newest first; main keeps the read state. */
	notices: TaskNotice[];
	open: boolean;
	view: TasksView;
	selectedTaskId: string | null;
	selectedRunId: string | null;
	editor: TaskEditorState | null;

	/** Subscribe to main's pushes; returns the unsubscribe. Called once per window. */
	connect: () => () => void;
	openTasks: (target?: SchedulerOpenTarget) => void;
	close: () => void;
	setView: (view: TasksView) => void;
	selectTask: (taskId: string | null) => void;
	selectRun: (runId: string | null) => void;
	openEditor: (editor: TaskEditorState) => void;
	closeEditor: () => void;
	save: (draft: TaskDraft, taskId?: string) => Promise<TaskSaveResult>;
	runNow: (taskId: string) => Promise<void>;
	setEnabled: (taskId: string, enabled: boolean) => Promise<void>;
	archive: (taskId: string) => Promise<void>;
	remove: (taskId: string) => Promise<void>;
	cancelRun: (runId: string) => Promise<void>;
	review: (runId: string, decision: "accepted" | "rejected", note?: string) => Promise<boolean>;
	setPaused: (paused: boolean) => Promise<void>;
	/** Land on a notice's run and mark it read. */
	openNotice: (notice: TaskNotice) => void;
	markAllNoticesRead: () => void;
}

const failed = (error: unknown) =>
	toast({
		variant: "error",
		title: translate("tasks.error.title"),
		message: describeError(error),
	});

function configOf(draft: TaskDraft): TaskConfig {
	return {
		title: draft.title,
		prompt: draft.prompt,
		cwd: draft.cwd,
		schedule: draft.schedule,
		model: draft.model,
		tools: draft.tools,
		useWorktree: draft.useWorktree,
		depth: draft.depth,
		timeoutMs: draft.timeoutMs,
		verify: draft.verify,
		notify: draft.notify,
	};
}

export const useSchedulerStore = create<SchedulerStore>()((set, get) => ({
	snapshot: null,
	progress: {},
	notices: [],
	open: false,
	view: "tasks",
	selectedTaskId: null,
	selectedRunId: null,
	editor: null,

	connect: () => {
		const api = window.omp.scheduler;
		let active = true;
		let sawSnapshot = false;
		let sawNotices = false;
		void api.snapshot().then(
			snapshot => {
				if (active && !sawSnapshot) set({ snapshot });
			},
			() => {},
		);
		void api.notices().then(
			notices => {
				if (active && !sawNotices) set({ notices });
			},
			() => {},
		);
		const unsubscribers = [
			api.onNotices(notices => {
				sawNotices = true;
				set({ notices });
			}),
			api.onSnapshot(snapshot => {
				sawSnapshot = true;
				set(state => {
					// Progress only lives while a run does; drop entries for runs that ended.
					const running = new Set(snapshot.runs.filter(run => run.state === "running").map(run => run.id));
					const progress: Record<string, RunProgress> = {};
					for (const [runId, value] of Object.entries(state.progress))
						if (running.has(runId)) progress[runId] = value;
					return { snapshot, progress };
				});
			}),
			api.onProgress((runId, progress) => set(state => ({ progress: { ...state.progress, [runId]: progress } }))),
			api.onOpen(target => get().openTasks(target)),
		];
		return () => {
			active = false;
			for (const unsubscribe of unsubscribers) unsubscribe();
		};
	},

	openTasks: target => {
		const view = target?.view ?? (target?.runId ? "runs" : get().view);
		set({
			open: true,
			view,
			selectedTaskId: target?.taskId ?? get().selectedTaskId,
			selectedRunId: target?.runId ?? (view === "runs" || view === "review" ? get().selectedRunId : null),
		});
		useUiStore.getState().openTasksPage();
	},
	openNotice: notice => {
		get().openTasks(notice.target);
		if (!notice.read) void window.omp.scheduler.markNoticesRead([notice.id]).catch(failed);
	},
	markAllNoticesRead: () => {
		if (get().notices.some(notice => !notice.read)) void window.omp.scheduler.markNoticesRead().catch(failed);
	},
	close: () => {
		set({ open: false, editor: null });
		useUiStore.getState().closeTasksPage();
	},
	setView: view => set({ view, selectedRunId: null }),
	selectTask: taskId => set({ selectedTaskId: taskId }),
	selectRun: runId => set({ selectedRunId: runId }),
	openEditor: editor => set({ editor }),
	closeEditor: () => set({ editor: null }),

	save: async (draft, taskId) => {
		const api = window.omp.scheduler;
		try {
			const result = taskId ? await api.update(taskId, configOf(draft)) : await api.create(draft);
			// A new task opens in the Tasks view, wherever it was created from.
			if (result.ok)
				set(taskId ? { selectedTaskId: result.task.id } : { selectedTaskId: result.task.id, view: "tasks" });
			return result;
		} catch (error) {
			failed(error);
			return { ok: false, problems: [] };
		}
	},
	runNow: async taskId => {
		try {
			const run = await window.omp.scheduler.runNow(taskId);
			if (run && (run.state === "queued" || run.state === "running")) {
				toast({ variant: "info", message: translate("tasks.toast.started") });
			}
		} catch (error) {
			failed(error);
		}
	},
	setEnabled: async (taskId, enabled) => {
		try {
			const result = await window.omp.scheduler.setEnabled(taskId, enabled);
			if (!result.ok) {
				toast({
					variant: "warning",
					message: result.problems.map(problem => translate(`tasks.problem.${problem}`)).join(" "),
				});
			}
		} catch (error) {
			failed(error);
		}
	},
	archive: async taskId => {
		try {
			await window.omp.scheduler.archive(taskId, true);
		} catch (error) {
			failed(error);
		}
	},
	remove: async taskId => {
		try {
			const deleted = await window.omp.scheduler.remove(taskId);
			if (deleted && get().selectedTaskId === taskId) set({ selectedTaskId: null });
		} catch (error) {
			failed(error);
		}
	},
	cancelRun: async runId => {
		try {
			await window.omp.scheduler.cancelRun(runId);
		} catch (error) {
			failed(error);
		}
	},
	review: async (runId, decision, note) => {
		try {
			return (await window.omp.scheduler.review(runId, decision, note)) !== null;
		} catch (error) {
			failed(error);
			return false;
		}
	},
	setPaused: async paused => {
		try {
			await window.omp.scheduler.setPaused(paused);
		} catch (error) {
			failed(error);
		}
	},
}));
