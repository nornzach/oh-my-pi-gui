import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import type {
	RunProgress,
	SchedulerOpenTarget,
	SchedulerSnapshot,
	TaskDraft,
	TaskNotice,
	TaskRun,
} from "../../shared/scheduler-types";
import { useSchedulerStore } from "./scheduler";
import { useToastStore } from "./toast";

interface FakeSchedulerApi {
	snapshot: Mock<() => Promise<SchedulerSnapshot>>;
	notices: Mock<() => Promise<TaskNotice[]>>;
	create: Mock;
	update: Mock;
	runNow: Mock;
	remove: Mock;
	onSnapshot: (cb: (snap: SchedulerSnapshot) => void) => () => void;
	onNotices: (cb: (notices: TaskNotice[]) => void) => () => void;
	onProgress: (cb: (runId: string, progress: RunProgress) => void) => () => void;
	onOpen: (cb: (target: SchedulerOpenTarget) => void) => () => void;
	emitSnapshot: (snap: SchedulerSnapshot) => void;
	emitNotices: (notices: TaskNotice[]) => void;
}

const initialSchedulerState = useSchedulerStore.getState();
const initialToastState = useToastStore.getState();

function makeSnapshot(overrides: Partial<SchedulerSnapshot> = {}): SchedulerSnapshot {
	return {
		tasks: [],
		runs: [],
		paused: false,
		health: { state: "healthy", heartbeatAt: 1, nextFireAt: null },
		limits: { minIntervalMs: 300_000, maxEnabledTasks: 20, maxConcurrentRuns: 1, reviewBacklog: 5, retainDays: 90 },
		reviewCount: 0,
		...overrides,
	};
}

function makeDraft(): TaskDraft {
	return {
		title: "Check",
		prompt: "Run check",
		cwd: "/work",
		schedule: { kind: "cron", expr: "0 9 * * *", tz: "UTC" },
		model: null,
		tools: "read_only",
		useWorktree: false,
		depth: { kind: "goal" },
		timeoutMs: 30 * 60_000,
		verify: null,
		notify: "on_change",
		origin: { sessionPath: null, createdBy: "user" },
		startPaused: false,
	};
}

let api: FakeSchedulerApi;

beforeEach(() => {
	const snapListeners = new Set<(snap: SchedulerSnapshot) => void>();
	const noticeListeners = new Set<(notices: TaskNotice[]) => void>();
	const progressListeners = new Set<(runId: string, progress: RunProgress) => void>();
	const openListeners = new Set<(target: SchedulerOpenTarget) => void>();

	api = {
		snapshot: vi.fn(async () => makeSnapshot()),
		notices: vi.fn(async () => []),
		create: vi.fn(),
		update: vi.fn(),
		runNow: vi.fn(),
		remove: vi.fn(),
		onSnapshot: cb => {
			snapListeners.add(cb);
			return () => snapListeners.delete(cb);
		},
		onNotices: cb => {
			noticeListeners.add(cb);
			return () => noticeListeners.delete(cb);
		},
		onProgress: cb => {
			progressListeners.add(cb);
			return () => progressListeners.delete(cb);
		},
		onOpen: cb => {
			openListeners.add(cb);
			return () => openListeners.delete(cb);
		},
		emitSnapshot: snap => {
			for (const cb of snapListeners) cb(snap);
		},
		emitNotices: notices => {
			for (const cb of noticeListeners) cb(notices);
		},
	};
	(globalThis as Record<string, unknown>).window = { omp: { scheduler: api } };
	useSchedulerStore.setState(initialSchedulerState, true);
	useToastStore.setState(initialToastState, true);
});

afterEach(() => {
	useSchedulerStore.setState(initialSchedulerState, true);
	useToastStore.setState(initialToastState, true);
	vi.restoreAllMocks();
});

describe("useSchedulerStore", () => {
	it("does not let a stale initial snapshot overwrite a newer pushed snapshot", async () => {
		const initialDeferred = Promise.withResolvers<SchedulerSnapshot>();
		api.snapshot.mockReturnValue(initialDeferred.promise);

		const disconnect = useSchedulerStore.getState().connect();
		const pushed = makeSnapshot({ paused: true, reviewCount: 3 });
		api.emitSnapshot(pushed);
		expect(useSchedulerStore.getState().snapshot).toEqual(pushed);

		initialDeferred.resolve(makeSnapshot({ paused: false, reviewCount: 0 }));
		await Promise.resolve();
		await Promise.resolve();
		expect(useSchedulerStore.getState().snapshot).toEqual(pushed);
		disconnect();
	});

	it("catches IPC errors in save() and shows an error toast instead of rejecting", async () => {
		api.create.mockRejectedValue(new Error("Invalid task draft"));
		const result = await useSchedulerStore.getState().save(makeDraft());
		expect(result).toEqual({ ok: false, problems: [] });
		expect(useToastStore.getState().toasts.some(entry => entry.variant === "error")).toBe(true);
	});

	it("only shows the started toast when runNow creates a queued or running run", async () => {
		const skippedRun: TaskRun = {
			id: "r-skip",
			taskId: "t1",
			taskRevision: 1,
			trigger: "manual",
			scheduledFor: null,
			createdAt: 1,
			state: "skipped_overlap",
			blocked: [],
			changedFiles: [],
			verification: { state: "none" },
			review: { state: "none" },
		};
		api.runNow.mockResolvedValueOnce(skippedRun);
		await useSchedulerStore.getState().runNow("t1");
		expect(useToastStore.getState().toasts).toHaveLength(0);

		api.runNow.mockResolvedValueOnce({ ...skippedRun, id: "r-go", state: "queued" });
		await useSchedulerStore.getState().runNow("t1");
		expect(useToastStore.getState().toasts).toHaveLength(1);
	});

	it("only clears selectedTaskId when remove() returns true", async () => {
		useSchedulerStore.setState({ selectedTaskId: "t1" });
		api.remove.mockResolvedValueOnce(false);
		await useSchedulerStore.getState().remove("t1");
		expect(useSchedulerStore.getState().selectedTaskId).toBe("t1");

		api.remove.mockResolvedValueOnce(true);
		await useSchedulerStore.getState().remove("t1");
		expect(useSchedulerStore.getState().selectedTaskId).toBeNull();
	});
});
