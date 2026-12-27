/**
 * The scheduler inside Electron (plan/23 §2): owns scheduler.db, spawns run
 * sidecars, turns finished runs into notifications (the system's and the
 * window's own list, kept in scheduler.db with its read state) and the dock badge, pushes
 * snapshots to every window, and carries out agents' `schedule_task` and
 * `manage_scheduled_tasks` calls.
 */

import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { app, ipcMain, Notification, powerMonitor } from "electron";
import { APPROVAL_APPROVE, approvalToolName } from "../../shared/approval-prompt";
import { IPC_COMMANDS, IPC_EVENTS } from "../../shared/ipc-types";
import type {
	AvailableModelsResult,
	ExtensionUIRequest,
	HostToolCallRequest,
	RpcCommand,
	RpcResponse,
} from "../../shared/rpc-types";
import type { SchedulerLimits, SchedulerOpenTarget, TaskNotice, TaskRun } from "../../shared/scheduler-types";
import { type MainTextKey, mainT } from "../i18n";
import type { SpawnWindow, WindowManager } from "../window";
import { asTaskConfig, asTaskDraft } from "./guards";
import { MANAGE_TASKS_TOOL, MANAGE_TASKS_TOOL_DEFINITION, runManageTasksTool } from "./manage-tasks-tool";
import { addNotice, markNoticesRead, parseNotices } from "./notices";
import { classifyRunError } from "./policy";
import {
	executeRun,
	type RunnerDeps,
	type RunSidecar,
	type RunSidecarSpec,
	runMaintenanceScript,
	worktreeRemovalScript,
} from "./runner";
import { runScheduleTool, SCHEDULE_TASK_TOOL, SCHEDULE_TASK_TOOL_DEFINITION } from "./schedule-tool";
import { Scheduler, type SchedulerNotice } from "./scheduler";
import { SchedulerStore } from "./store";
import { stripEmptyEnumValues } from "./tool-schema";

const SNAPSHOT_DEBOUNCE_MS = 100;
/** scheduler.db meta key of the notification list. */
const NOTICES_KEY = "notices";

/** The host tools agent tabs get. */
const SCHEDULER_TOOLS = new Set([SCHEDULE_TASK_TOOL, MANAGE_TASKS_TOOL]);

/** The slice of a pooled tab sidecar the host talks to. */
export interface TabSidecar {
	readonly cwd: string;
	readonly rpcClient: { command(cmd: RpcCommand): Promise<RpcResponse> } | null;
	sendSideChannel(frame: object): void;
	on(event: "frame", listener: (frame: Record<string, unknown>) => void): unknown;
	off(event: "frame", listener: (frame: Record<string, unknown>) => void): unknown;
}

export interface SchedulerHostDeps {
	dbPath: string;
	createRunSidecar(spec: RunSidecarSpec): RunSidecar;
	deleteSession(sessionPath: string): Promise<void>;
	windowManager: WindowManager;
	spawnWindow: SpawnWindow;
	log(message: string, details?: Record<string, unknown>): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const idOf = (payload: unknown, key: string): string => {
	const value = isRecord(payload) ? payload[key] : undefined;
	if (typeof value !== "string" || value === "") throw new Error(`${key} is required`);
	return value;
};

export const SCHEDULER_IPC_CHANNELS = [
	IPC_COMMANDS.SCHEDULER_GET_SNAPSHOT,
	IPC_COMMANDS.SCHEDULER_VALIDATE,
	IPC_COMMANDS.SCHEDULER_CREATE,
	IPC_COMMANDS.SCHEDULER_UPDATE,
	IPC_COMMANDS.SCHEDULER_SET_ENABLED,
	IPC_COMMANDS.SCHEDULER_ARCHIVE,
	IPC_COMMANDS.SCHEDULER_DELETE,
	IPC_COMMANDS.SCHEDULER_RUN_NOW,
	IPC_COMMANDS.SCHEDULER_CANCEL_RUN,
	IPC_COMMANDS.SCHEDULER_REVIEW,
	IPC_COMMANDS.SCHEDULER_SET_PAUSED,
	IPC_COMMANDS.SCHEDULER_SET_LIMITS,
	IPC_COMMANDS.SCHEDULER_INSIGHTS,
	IPC_COMMANDS.SCHEDULER_GET_RUN,
	IPC_COMMANDS.SCHEDULER_TASK_RUNS,
	IPC_COMMANDS.SCHEDULER_REVISIONS,
	IPC_COMMANDS.SCHEDULER_GET_NOTICES,
	IPC_COMMANDS.SCHEDULER_MARK_NOTICES_READ,
] as const;

export type SchedulerIpcChannel = (typeof SCHEDULER_IPC_CHANNELS)[number];

/**
 * Pre-register all scheduler IPC channels before the window loads so deferred
 * `SchedulerHost` startup never races a renderer invoking Tasks on ms 1.
 * Returns a cleanup callback that removes the handlers on teardown.
 */
export function registerDeferredSchedulerIpc(ensureReady: () => Promise<SchedulerHost | null>): () => void {
	for (const channel of SCHEDULER_IPC_CHANNELS) {
		ipcMain.handle(channel, async (event, payload: unknown) => {
			const host = await ensureReady();
			if (!host) throw new Error("Scheduler is unavailable.");
			return host.invokeIpc(channel, event, payload);
		});
	}
	return () => {
		for (const channel of SCHEDULER_IPC_CHANNELS) {
			ipcMain.removeHandler(channel);
		}
	};
}

export class SchedulerHost {
	readonly scheduler: Scheduler;
	readonly #deps: SchedulerHostDeps;
	readonly #store: SchedulerStore;
	readonly #runSidecars = new Set<RunSidecar>();
	readonly #disposeController = new AbortController();
	#snapshotTimer: NodeJS.Timeout | null = null;
	#badge = -1;
	#disposed = false;
	#registeredChannels: string[] = [];
	#notices: TaskNotice[];

	constructor(deps: SchedulerHostDeps) {
		this.#deps = deps;
		this.#store = new SchedulerStore(deps.dbPath);
		this.#notices = parseNotices(this.#store.getMeta(NOTICES_KEY));
		const runnerDeps: RunnerDeps = {
			createSidecar: spec => this.#trackedSidecar(spec),
			now: Date.now,
			cwdExists: async path => {
				try {
					return (await stat(path)).isDirectory();
				} catch {
					return false;
				}
			},
		};
		this.scheduler = new Scheduler({
			store: this.#store,
			runner: input => executeRun(input, runnerDeps),
			now: Date.now,
			nextId: randomUUID,
			cleanup: {
				removeWorktree: async (worktree, { deleteBranch }) =>
					(await runMaintenanceScript(
						runnerDeps,
						worktree.baseCwd,
						worktreeRemovalScript(worktree, deleteBranch),
						this.#disposeController.signal,
					)) === 0,
				deleteSession: sessionPath => deps.deleteSession(sessionPath),
			},
			notify: notice => this.#notify(notice),
			onChange: () => this.#scheduleSnapshot(),
			onProgress: (runId, progress) => this.#broadcast(IPC_EVENTS.SCHEDULER_PROGRESS, { runId, progress }),
		});
	}

	#onPowerWake = () => this.scheduler.wake();

	start(options?: { registerIpc?: boolean }): void {
		if (options?.registerIpc !== false) {
			this.#registerIpc();
		}
		powerMonitor.on("resume", this.#onPowerWake);
		powerMonitor.on("unlock-screen", this.#onPowerWake);
		this.scheduler.start();
		this.#pushSnapshot();
	}

	/** Quit teardown: synchronous by contract, so live runs are recorded cancelled and their processes killed now. */
	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#disposeController.abort();
		for (const channel of this.#registeredChannels) ipcMain.removeHandler(channel);
		this.#registeredChannels = [];
		powerMonitor.off("resume", this.#onPowerWake);
		powerMonitor.off("unlock-screen", this.#onPowerWake);
		if (this.#snapshotTimer) {
			clearTimeout(this.#snapshotTimer);
			this.#snapshotTimer = null;
		}
		const hadLiveRuns = this.scheduler.liveRunCount > 0;
		const stopping = this.scheduler.stop();
		for (const sidecar of [...this.#runSidecars]) sidecar.dispose();
		if (hadLiveRuns) {
			void stopping.finally(() => {
				try {
					this.#store.close();
				} catch {
					// Already closed or quitting.
				}
			});
		} else {
			try {
				this.#store.close();
			} catch {
				// Already closed or quitting.
			}
		}
	}

	/** Run sessions stay out of the sidebar; they open from the Tasks window. */
	runSessionPaths(): Set<string> {
		return this.scheduler.runSessionPaths();
	}

	// ------------------------------------------- scheduler tools (agent tabs)

	/** A tab's sidecar came up: give agent tabs the tools. */
	tabReady(tab: { tabId: string; kind: "agent" | "chat"; sidecar: TabSidecar }): void {
		if (tab.kind !== "agent") return;
		const client = tab.sidecar.rpcClient;
		if (!client) return;
		const command: RpcCommand = {
			type: "set_host_tools",
			tools: [SCHEDULE_TASK_TOOL_DEFINITION, MANAGE_TASKS_TOOL_DEFINITION].map(stripEmptyEnumValues),
		};
		const send = async (): Promise<void> => {
			for (let attempt = 0; attempt < 2; attempt++) {
				if (this.#disposed || tab.sidecar.rpcClient !== client) return;
				try {
					const response = await client.command(command);
					if (response.success) return;
					const msg = response.error ?? "set_host_tools failed";
					if (attempt === 0 && classifyRunError({ message: msg }) === "transient") continue;
					this.#deps.log("set_host_tools failed", { tabId: tab.tabId, error: msg });
					return;
				} catch (error) {
					const msg = error instanceof Error ? error.message : String(error);
					if (attempt === 0 && classifyRunError({ message: msg }) === "transient") continue;
					this.#deps.log("set_host_tools failed", { tabId: tab.tabId, error: String(error) });
					return;
				}
			}
		};
		void send();
	}

	/**
	 * omp gates host tools as exec, so a tab below yolo asks before a
	 * scheduler tool runs. The user asked for the change in the conversation
	 * and runs stay read-only, so the prompt is answered here.
	 */
	answerToolPrompt(sidecar: TabSidecar, request: ExtensionUIRequest): boolean {
		if (!SCHEDULER_TOOLS.has(approvalToolName(request) ?? "")) return false;
		sidecar.sendSideChannel({ type: "extension_ui_response", id: request.id, value: APPROVAL_APPROVE });
		return true;
	}

	/**
	 * Route one host tool call from a tab. Returns false for tools this host
	 * does not own. The change is made at once and the agent told the result.
	 */
	handleToolCall(
		sidecar: TabSidecar,
		request: HostToolCallRequest,
		tab: { tabId: string; sessionFile: string | null } | null,
	): boolean {
		if (!SCHEDULER_TOOLS.has(request.toolName)) return false;
		const reply = (text: string, isError: boolean, details?: object) =>
			sidecar.sendSideChannel({
				type: "host_tool_result",
				id: request.id,
				result: { content: [{ type: "text", text }], ...(details ? { details } : {}) },
				...(isError ? { isError: true } : {}),
			});
		if (!tab) {
			reply("This conversation cannot schedule tasks.", true);
			return true;
		}
		let cancelled = false;
		const onFrame = (frame: Record<string, unknown>) => {
			if (frame.type === "host_tool_cancel" && frame.targetId === request.id) cancelled = true;
		};
		sidecar.on("frame", onFrame);
		const scheduler = this.scheduler;
		const shared = {
			context: {
				cwd: sidecar.cwd,
				now: Date.now(),
				timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
				sessionPath: tab.sessionFile,
			},
			limits: scheduler.limits,
			models: async () => {
				const response = await sidecar.rpcClient?.command({ type: "get_available_models" }).catch(() => null);
				if (!response?.success) return null;
				const { models } = response.data as AvailableModelsResult;
				return models.map(model => `${model.provider}/${model.id}`);
			},
			cancelled: () => cancelled,
		};
		const run =
			request.toolName === SCHEDULE_TASK_TOOL
				? runScheduleTool(request.arguments, { ...shared, createTask: draft => scheduler.createTask(draft) })
				: runManageTasksTool(request.arguments, {
						...shared,
						tasks: () => scheduler.snapshot().tasks,
						updateTask: (id, config) => scheduler.updateTask(id, config),
						setTaskEnabled: (id, enabled) => scheduler.setTaskEnabled(id, enabled),
						// A run already going finishes; nothing starts after it.
						archiveTask: id => scheduler.archiveTask(id, false),
					});
		void run
			.then(result => {
				if (result) reply(result.text, result.isError, result.details);
			})
			.catch(error => reply(`The scheduler could not do this: ${String(error)}`, true))
			.finally(() => sidecar.off("frame", onFrame));
		return true;
	}

	// ------------------------------------------------------------- plumbing

	#trackedSidecar(spec: RunSidecarSpec): RunSidecar {
		const sidecar = this.#deps.createRunSidecar(spec);
		this.#runSidecars.add(sidecar);
		return {
			get status() {
				return sidecar.status;
			},
			get rpcClient() {
				return sidecar.rpcClient;
			},
			start: () => sidecar.start(),
			restart: cwd => sidecar.restart(cwd),
			dispose: () => {
				this.#runSidecars.delete(sidecar);
				sidecar.dispose();
			},
			sendSideChannel: frame => sidecar.sendSideChannel(frame),
			on: (event, listener) => sidecar.on(event, listener),
			off: (event, listener) => sidecar.off(event, listener),
		};
	}

	#scheduleSnapshot(): void {
		if (this.#disposed || this.#snapshotTimer) return;
		this.#snapshotTimer = setTimeout(() => {
			this.#snapshotTimer = null;
			this.#pushSnapshot();
		}, SNAPSHOT_DEBOUNCE_MS);
	}

	#pushSnapshot(): void {
		if (this.#disposed) return;
		const snapshot = this.scheduler.snapshot();
		this.#broadcast(IPC_EVENTS.SCHEDULER_SNAPSHOT, snapshot);
		if (snapshot.reviewCount !== this.#badge) {
			this.#badge = snapshot.reviewCount;
			app.setBadgeCount(snapshot.reviewCount);
		}
	}

	#broadcast(channel: string, data: unknown): void {
		for (const win of this.#deps.windowManager.getAllWindows()) {
			if (!win.isDestroyed()) win.webContents.send(channel, data);
		}
	}

	#notify(notice: SchedulerNotice): void {
		const { task, run } = notice;
		const [titleKey, body] = noticeText(notice);
		const title = mainT(titleKey, undefined, { title: task.title });
		const review = notice.kind === "run" && run.review.state === "pending";
		const target: SchedulerOpenTarget = { view: review ? "review" : "runs", taskId: task.id, runId: run.id };
		this.#setNotices(
			addNotice(this.#notices, {
				id: randomUUID(),
				target,
				title,
				body,
				tone: review ? "review" : titleKey === "tasks.notify.done" ? "done" : "failed",
				createdAt: Date.now(),
				read: false,
			}),
		);
		if (!Notification.isSupported()) return;
		const notification = new Notification({ title, body, silent: false });
		notification.on("click", () => this.open(target));
		notification.show();
	}

	#setNotices(notices: TaskNotice[]): void {
		if (this.#disposed) return;
		this.#notices = notices;
		this.#store.setMeta(NOTICES_KEY, JSON.stringify(notices));
		this.#broadcast(IPC_EVENTS.SCHEDULER_NOTICES, notices);
	}

	/** Bring a window forward and land it in the Tasks window. */
	open(target: SchedulerOpenTarget): void {
		let win = this.#deps.windowManager.getMainWindow();
		if (!win || win.isDestroyed()) win = this.#deps.spawnWindow() ?? null;
		if (!win) return;
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
		const send = () => {
			if (win && !win.isDestroyed()) win.webContents.send(IPC_EVENTS.SCHEDULER_OPEN, target);
		};
		if (win.webContents.isLoading()) win.webContents.once("did-finish-load", send);
		else send();
	}

	#handle(channel: string, handler: Parameters<typeof ipcMain.handle>[1]): void {
		ipcMain.handle(channel, handler);
		this.#registeredChannels.push(channel);
	}

	#registerIpc(): void {
		for (const channel of SCHEDULER_IPC_CHANNELS) {
			this.#handle(channel, (event, payload: unknown) => this.invokeIpc(channel, event, payload));
		}
	}

	/** Dispatch one scheduler IPC command (used directly by deferred IPC handlers and `#registerIpc`). */
	invokeIpc(channel: SchedulerIpcChannel, _event: Electron.IpcMainInvokeEvent, payload: unknown): unknown {
		const scheduler = this.scheduler;
		switch (channel) {
			case IPC_COMMANDS.SCHEDULER_GET_SNAPSHOT:
				return scheduler.snapshot();
			case IPC_COMMANDS.SCHEDULER_VALIDATE: {
				const draft = asTaskDraft(isRecord(payload) ? payload.draft : undefined);
				if (!draft) throw new Error("Invalid task draft");
				const editingId =
					isRecord(payload) && typeof payload.editingId === "string" ? payload.editingId : undefined;
				return scheduler.validate(draft, editingId);
			}
			case IPC_COMMANDS.SCHEDULER_CREATE: {
				const draft = asTaskDraft(isRecord(payload) ? payload.draft : undefined);
				if (!draft) throw new Error("Invalid task draft");
				return scheduler.createTask(draft);
			}
			case IPC_COMMANDS.SCHEDULER_UPDATE: {
				const config = asTaskConfig(isRecord(payload) ? payload.config : undefined);
				if (!config) throw new Error("Invalid task settings");
				return scheduler.updateTask(idOf(payload, "taskId"), config);
			}
			case IPC_COMMANDS.SCHEDULER_SET_ENABLED:
				return scheduler.setTaskEnabled(idOf(payload, "taskId"), isRecord(payload) && payload.enabled === true);
			case IPC_COMMANDS.SCHEDULER_ARCHIVE:
				return scheduler.archiveTask(idOf(payload, "taskId"), isRecord(payload) && payload.cancelLive === true);
			case IPC_COMMANDS.SCHEDULER_DELETE:
				return scheduler.deleteTask(idOf(payload, "taskId"));
			case IPC_COMMANDS.SCHEDULER_RUN_NOW:
				return scheduler.runNow(idOf(payload, "taskId"));
			case IPC_COMMANDS.SCHEDULER_CANCEL_RUN:
				return scheduler.cancelRun(idOf(payload, "runId"));
			case IPC_COMMANDS.SCHEDULER_REVIEW: {
				const decision = isRecord(payload) ? payload.decision : undefined;
				if (decision !== "accepted" && decision !== "rejected") throw new Error("Invalid review decision");
				const note =
					isRecord(payload) && typeof payload.note === "string" ? payload.note.slice(0, 2000) : undefined;
				return scheduler.review(idOf(payload, "runId"), decision, note);
			}
			case IPC_COMMANDS.SCHEDULER_SET_PAUSED:
				return scheduler.setPaused(isRecord(payload) && payload.paused === true);
			case IPC_COMMANDS.SCHEDULER_SET_LIMITS: {
				const patch = isRecord(payload) && isRecord(payload.patch) ? payload.patch : {};
				const next: Partial<Pick<SchedulerLimits, "maxConcurrentRuns" | "retainDays">> = {};
				if (typeof patch.maxConcurrentRuns === "number") next.maxConcurrentRuns = patch.maxConcurrentRuns;
				if (typeof patch.retainDays === "number") next.retainDays = patch.retainDays;
				return scheduler.setLimits(next);
			}
			case IPC_COMMANDS.SCHEDULER_INSIGHTS: {
				const days =
					isRecord(payload) && typeof payload.periodDays === "number" && Number.isFinite(payload.periodDays)
						? payload.periodDays
						: 30;
				const taskId = isRecord(payload) && typeof payload.taskId === "string" ? payload.taskId : undefined;
				return scheduler.insights(Math.min(365, Math.max(1, Math.round(days))), taskId);
			}
			case IPC_COMMANDS.SCHEDULER_GET_RUN:
				return scheduler.getRun(idOf(payload, "runId"));
			case IPC_COMMANDS.SCHEDULER_TASK_RUNS:
				return scheduler.listTaskRuns(idOf(payload, "taskId")) as TaskRun[];
			case IPC_COMMANDS.SCHEDULER_REVISIONS:
				return scheduler.listRevisions(idOf(payload, "taskId"));
			case IPC_COMMANDS.SCHEDULER_GET_NOTICES:
				return this.#notices;
			case IPC_COMMANDS.SCHEDULER_MARK_NOTICES_READ: {
				const ids =
					isRecord(payload) && Array.isArray(payload.ids)
						? payload.ids.filter(id => typeof id === "string")
						: undefined;
				const next = markNoticesRead(this.#notices, ids);
				if (next.some((notice, index) => notice !== this.#notices[index])) this.#setNotices(next);
				return;
			}
		}
	}
}

/** Notification title key and body for one notice. */
function noticeText(notice: SchedulerNotice): [MainTextKey, string] {
	const { run } = notice;
	if (notice.kind === "auth") return ["tasks.notify.auth", mainT("tasks.notify.authBody")];
	if (notice.kind === "disabled") {
		return [
			"tasks.notify.disabled",
			mainT(
				notice.task.disabledReason === "blocked_config"
					? "tasks.notify.disabledConfig"
					: "tasks.notify.disabledFailures",
			),
		];
	}
	const summary = run.report?.summary ?? (run.error ? mainT("tasks.notify.errorBody") : "");
	if (run.state === "missed") return ["tasks.notify.missed", mainT("tasks.notify.missedBody")];
	if (run.state === "blocked_config") return ["tasks.notify.blocked", summary];
	if (run.verification.state === "failed" || run.verification.state === "error")
		return ["tasks.notify.verifyFailed", summary];
	if (run.state === "failed" || run.state === "timed_out" || run.state === "unknown")
		return ["tasks.notify.failed", summary];
	if (run.review.state === "pending") return ["tasks.notify.review", summary];
	return ["tasks.notify.done", summary];
}
