/**
 * Todo dock card: the live todo list rendered in the center dock above the
 * composer (previously the workspace drawer's todo tab). Phases as
 * collapsible sections, status badges, inline edit on double-click, drag
 * reorder via @dnd-kit, persisted through the set_todos RPC. Renders nothing
 * when the session has no todos and no reminder pending.
 */

import {
	closestCenter,
	DndContext,
	type DragEndEvent,
	KeyboardSensor,
	PointerSensor,
	useDroppable,
	useSensor,
	useSensors,
} from "@dnd-kit/core";
import {
	arrayMove,
	SortableContext,
	sortableKeyboardCoordinates,
	useSortable,
	verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import {
	AlertCircle,
	AlertTriangle,
	Check,
	CheckCircle2,
	ChevronRight,
	Circle,
	GripVertical,
	ListTodo,
	Pencil,
	Plus,
	Trash2,
	X,
	XCircle,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TodoPhase, TodoTask } from "../../../../shared/rpc-types";
import { useT } from "../../../lib/i18n";
import { isImeKeyEvent } from "../../../lib/ime";
import { onEscape } from "../../../lib/keymap";
import { type OptimisticTarget, optimisticWrite } from "../../../lib/optimistic";
import { useTabRpc } from "../../../lib/tab-rpc";
import { sessionRuntimeStore, useRuntimeTabId } from "../../../stores/session-runtime-context";
import { toast } from "../../../stores/toast";
import { type TodoStore, type UiTodoPhase, type UiTodoTask, useTodoStore } from "../../../stores/todo";
import { anchorFromEvent, ContextMenu, type ContextMenuAnchor, type ContextMenuItem } from "../../common/ContextMenu";
import { DockCard } from "./DockCard";
import { buildTodoDockSummary } from "./dock-summary";
import { useWorkspaceDockFocus } from "./WorkspaceDockFocus";

const STATUS_LABEL_KEY: Record<TodoTask["status"], string> = {
	pending: "todoPanel.status.pending",
	in_progress: "todoPanel.status.inProgress",
	completed: "todoPanel.status.completed",
	abandoned: "todoPanel.status.abandoned",
};

/**
 * Abandoned is a verdict about a task, not a step on the way to done, so it
 * stays out of the click loop: it is set from the row's context menu, and a
 * click on an abandoned task returns it to pending.
 */
const STATUS_CYCLE: TodoTask["status"][] = ["pending", "in_progress", "completed"];

function nextStatus(current: TodoTask["status"]): TodoTask["status"] {
	return STATUS_CYCLE[(STATUS_CYCLE.indexOf(current) + 1) % STATUS_CYCLE.length] ?? "pending";
}

function TodoStatusIcon({ status }: { status: TodoTask["status"] }) {
	if (status === "in_progress") {
		return <span aria-hidden="true" className="h-2 w-2 rounded-full bg-[var(--omp-link)]" />;
	}
	if (status === "completed") {
		return <CheckCircle2 aria-hidden="true" className="text-[var(--omp-muted)]" size={15} />;
	}
	if (status === "abandoned") {
		return <AlertCircle aria-hidden="true" className="text-[var(--omp-error)]" size={15} />;
	}
	return <Circle aria-hidden="true" className="text-[var(--omp-dim)]" size={15} strokeDasharray="2.5 2.5" />;
}

function todoPayload(phases: UiTodoPhase[]): TodoPhase[] {
	return phases.map(phase => ({
		name: phase.name,
		tasks: phase.tasks.map(task => ({ content: task.content, status: task.status })),
	}));
}

interface SortableTaskRowProps {
	task: UiTodoTask;
	phaseId: string;
	onPatch: (phaseId: string, taskId: string, patch: Partial<UiTodoTask>) => void;
	onDelete: (phaseId: string, taskId: string) => void;
}

const SortableTaskRow = memo(function SortableTaskRow({ task, phaseId, onPatch, onDelete }: SortableTaskRowProps) {
	const t = useT();
	const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: task.id });
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(task.content);
	const [statusMenu, setStatusMenu] = useState<ContextMenuAnchor>();
	const statusItems: ContextMenuItem[] = [
		{
			danger: true,
			id: "abandoned",
			icon: XCircle,
			label: t("todoPanel.markAbandoned"),
			onSelect: () => {
				setStatusMenu(undefined);
				onPatch(phaseId, task.id, { status: "abandoned" });
			},
		},
		{
			danger: true,
			id: "delete",
			icon: Trash2,
			label: t("todoPanel.deleteTask"),
			onSelect: () => {
				setStatusMenu(undefined);
				onDelete(phaseId, task.id);
			},
		},
	];
	const commit = () => {
		const content = draft.trim();
		setEditing(false);
		if (content && content !== task.content) onPatch(phaseId, task.id, { content });
		else setDraft(task.content);
	};

	return (
		<div
			className={`group flex min-h-8 items-start gap-1.5 rounded-md px-1 py-1.5 text-omp-md leading-relaxed transition-colors ${
				isDragging ? "z-10 bg-(--omp-selected-bg) shadow-md shadow-black/30" : "hover:bg-(--omp-bg-tertiary)"
			}`}
			ref={setNodeRef}
			style={{
				transform: transform
					? `translate3d(${transform.x}px, ${transform.y}px, 0) scaleX(${transform.scaleX}) scaleY(${transform.scaleY})`
					: undefined,
				transition,
			}}
		>
			<button
				aria-label={t("todoPanel.reorder")}
				className="grid size-6 shrink-0 cursor-grab place-items-center text-(--omp-dim) opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 active:cursor-grabbing"
				{...attributes}
				{...listeners}
				type="button"
			>
				<GripVertical size={12} />
			</button>
			<button
				aria-label={t("todoPanel.statusAria", {
					status: t(STATUS_LABEL_KEY[task.status] ?? "todoPanel.status.pending"),
				})}
				className="omp-pressable flex h-6 w-6 shrink-0 items-center justify-center rounded-full"
				onClick={() => onPatch(phaseId, task.id, { status: nextStatus(task.status) })}
				onContextMenu={event => setStatusMenu(anchorFromEvent(event))}
				title={t("todoPanel.cycleHint")}
				type="button"
			>
				<TodoStatusIcon status={task.status} />
			</button>
			{statusMenu && (
				<ContextMenu
					items={statusItems}
					onClose={() => setStatusMenu(undefined)}
					x={statusMenu.x}
					y={statusMenu.y}
				/>
			)}
			{editing ? (
				<div
					className="flex min-w-0 flex-1 flex-wrap items-start justify-end gap-1"
					onBlur={event => {
						if (!event.currentTarget.contains(event.relatedTarget)) commit();
					}}
				>
					<textarea
						autoFocus
						aria-label={t("todoPanel.edit")}
						className="min-h-8 w-full min-w-0 resize-y rounded-md border border-(--omp-border-accent) bg-(--omp-input-bg) px-2 py-1 text-omp-md text-(--omp-text) [field-sizing:content] focus:outline-none"
						rows={2}
						onChange={event => setDraft(event.target.value)}
						onKeyDown={event => {
							if (isImeKeyEvent(event)) return;
							if (event.key === "Enter" && !event.shiftKey) {
								event.preventDefault();
								commit();
							}
							onEscape(event, () => {
								setDraft(task.content);
								setEditing(false);
							});
						}}
						value={draft}
					/>
					<button aria-label={t("common.save")} className="text-(--omp-success)" onClick={commit} type="button">
						<Check size={12} />
					</button>
					<button
						aria-label={t("common.cancel")}
						className="text-(--omp-muted)"
						onClick={() => {
							setDraft(task.content);
							setEditing(false);
						}}
						type="button"
					>
						<X size={12} />
					</button>
				</div>
			) : (
				<>
					<span
						className={`min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere ${
							task.status === "abandoned"
								? "text-(--omp-dim) line-through"
								: task.status === "completed"
									? "text-(--omp-muted)"
									: "text-(--omp-text)"
						}`}
						onDoubleClick={() => {
							setDraft(task.content);
							setEditing(true);
						}}
						title={task.content}
					>
						{task.content}
					</span>
					<button
						aria-label={t("todoPanel.edit")}
						className="grid size-6 shrink-0 place-items-center rounded text-(--omp-dim) opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-(--omp-text)"
						onClick={() => {
							setDraft(task.content);
							setEditing(true);
						}}
						type="button"
					>
						<Pencil size={11} />
					</button>
					<button
						aria-label={t("todoPanel.deleteTask")}
						className="grid size-6 shrink-0 place-items-center rounded text-(--omp-dim) opacity-0 transition-opacity group-hover:opacity-100 focus-visible:opacity-100 hover:text-(--omp-error)"
						onClick={() => onDelete(phaseId, task.id)}
						type="button"
					>
						<Trash2 size={11} />
					</button>
				</>
			)}
		</div>
	);
});

function PhaseSection({
	phase,
	fullPhase,
	hideHeader,
	collapsed,
	allowAdd,
	onToggle,
	onPatch,
	onDelete,
	onAdd,
}: {
	phase: UiTodoPhase;
	fullPhase?: UiTodoPhase;
	hideHeader: boolean;
	collapsed: boolean;
	allowAdd: boolean;
	onToggle: () => void;
	onPatch: (phaseId: string, taskId: string, patch: Partial<UiTodoTask>) => void;
	onDelete: (phaseId: string, taskId: string) => void;
	onAdd: (phaseId: string, content: string) => void;
}) {
	const t = useT();
	const [adding, setAdding] = useState(false);
	const [newTask, setNewTask] = useState("");
	const committingRef = useRef(false);
	const { setNodeRef: setHeaderDropRef, isOver: isHeaderOver } = useDroppable({
		id: `phase:${phase.id}`,
		disabled: hideHeader,
	});
	const { setNodeRef: setEmptyDropRef, isOver: isEmptyOver } = useDroppable({
		id: `phase-empty:${phase.id}`,
		disabled: (fullPhase ?? phase).tasks.length > 0,
	});
	const countSource = fullPhase ?? phase;
	const done = countSource.tasks.filter(task => task.status === "completed").length;
	const total = countSource.tasks.length;

	const cancelAdd = () => {
		if (committingRef.current) return;
		committingRef.current = true;
		setAdding(false);
		setNewTask("");
		queueMicrotask(() => {
			committingRef.current = false;
		});
	};

	const commitAdd = () => {
		if (committingRef.current) return;
		committingRef.current = true;
		const content = newTask.trim();
		setAdding(false);
		setNewTask("");
		if (content) onAdd(phase.id, content);
		queueMicrotask(() => {
			committingRef.current = false;
		});
	};

	return (
		<section className="mb-2 last:mb-0">
			{!hideHeader && (
				<button
					aria-expanded={!collapsed}
					className={`flex w-full items-start gap-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-(--omp-bg-tertiary)${isHeaderOver ? " bg-(--omp-selected-bg)/50" : ""}`}
					onClick={onToggle}
					ref={setHeaderDropRef}
					type="button"
				>
					<ChevronRight
						className="omp-disclosure-chevron mt-0.5 shrink-0 text-(--omp-dim)"
						size={12}
						style={{ transform: collapsed ? undefined : "rotate(90deg)" }}
					/>
					<span className="min-w-0 flex-1 wrap-anywhere text-omp-sm font-semibold text-(--omp-text)">
						{phase.name}
					</span>
					<span className="shrink-0 text-omp-xs tabular-nums text-(--omp-dim)">
						{done}/{total}
					</span>
				</button>
			)}
			{(hideHeader || !collapsed) && (
				<SortableContext items={phase.tasks.map(task => task.id)} strategy={verticalListSortingStrategy}>
					<div className={hideHeader ? "" : "ml-2 border-l border-(--omp-border-muted) pl-1.5"}>
						{phase.tasks.map(task => (
							<SortableTaskRow
								key={task.id}
								onDelete={onDelete}
								onPatch={onPatch}
								phaseId={phase.id}
								task={task}
							/>
						))}
						{total === 0 && (
							<div
								ref={setEmptyDropRef}
								className={`py-1 text-omp-sm text-(--omp-dim) italic${isEmptyOver ? " rounded bg-(--omp-selected-bg)/40 px-1" : ""}`}
							>
								{t("todoPanel.noTasks")}
							</div>
						)}
						{allowAdd &&
							(adding ? (
								<div className="mt-1 flex items-center gap-1 px-1">
									<input
										aria-label={t("todoPanel.addTaskPlaceholder")}
										autoFocus
										className="min-w-0 flex-1 rounded border border-(--omp-border) bg-transparent px-2 py-1 text-omp-sm text-(--omp-text) outline-none focus:border-(--omp-accent)"
										onBlur={commitAdd}
										onChange={e => setNewTask(e.target.value)}
										onKeyDown={e => {
											if (isImeKeyEvent(e)) return;
											if (e.key === "Enter") {
												e.preventDefault();
												commitAdd();
											} else if (onEscape(e, cancelAdd)) {
												e.stopPropagation();
											}
										}}
										placeholder={t("todoPanel.addTaskPlaceholder")}
										type="text"
										value={newTask}
									/>
								</div>
							) : (
								<button
									className="mt-0.5 flex items-center gap-1 rounded px-1.5 py-1 text-omp-xs text-(--omp-dim) transition-colors hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text)"
									onClick={() => setAdding(true)}
									type="button"
								>
									<Plus size={11} />
									<span>{t("todoPanel.addTask")}</span>
								</button>
							))}
					</div>
				</SortableContext>
			)}
		</section>
	);
}

export function TodoDockCard() {
	const rpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const todoStore = sessionRuntimeStore<TodoStore>(tabId, "todo") ?? useTodoStore;
	const t = useT();
	const { managed, focusedCard, focusCard, clearFocus } = useWorkspaceDockFocus();
	const focused = focusedCard === "todo";
	const showFull = !managed || focused;
	const phases = useTodoStore(state => state.phases) ?? [];
	const reminderVisible = useTodoStore(state => state.reminderVisible) ?? false;
	const reminderTodos = useTodoStore(state => state.reminderTodos) ?? [];
	const clearReminder = useTodoStore(state => state.clearReminder);
	const setPhases = useTodoStore(state => state.setPhases);

	const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
	const sensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	);

	/* The dock edits through setPhases, which archives each change as a
	   transcript snapshot — so both the optimistic value and its rollback go
	   through it instead of assigning `phases` behind the archive's back. */
	const writes = useMemo<OptimisticTarget<TodoStore>>(
		() => ({
			getState: () => todoStore.getState(),
			setState: partial => {
				if (partial.phases) setPhases(partial.phases);
				else todoStore.setState(partial);
			},
		}),
		[setPhases, todoStore],
	);

	const applyPhases = useCallback(
		(updater: (current: UiTodoPhase[]) => UiTodoPhase[]) => {
			let payload: TodoPhase[] | null = null;
			void optimisticWrite({
				store: writes,
				mutate: state => {
					const next = updater(state.phases);
					if (next === state.phases) return {};
					payload = todoPayload(next);
					return { phases: next };
				},
				persist: () => rpc.setTodos(payload ?? todoPayload(writes.getState().phases)),
				onFailure: message => toast({ variant: "error", title: t("todoPanel.updateFailed"), message }),
			});
		},
		[rpc, t, writes],
	);

	const patchTask = useCallback(
		(phaseId: string, taskId: string, patch: Partial<UiTodoTask>) => {
			applyPhases(current => {
				let changed = false;
				const next = current.map(phase => {
					if (phase.id !== phaseId) return phase;
					let phaseChanged = false;
					const tasks = phase.tasks.map(task => {
						if (task.id !== taskId) return task;
						phaseChanged = true;
						return { ...task, ...patch };
					});
					if (!phaseChanged) return phase;
					changed = true;
					return { ...phase, tasks };
				});
				return changed ? next : current;
			});
		},
		[applyPhases],
	);

	const addTask = useCallback(
		(phaseId: string, content: string) => {
			const id = `task-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
			applyPhases(current => {
				if (!current.some(phase => phase.id === phaseId)) return current;
				return current.map(phase =>
					phase.id !== phaseId
						? phase
						: {
								...phase,
								tasks: [...phase.tasks, { id, content, status: "pending" as const }],
							},
				);
			});
		},
		[applyPhases],
	);

	const deleteTask = useCallback(
		(phaseId: string, taskId: string) => {
			applyPhases(current => {
				let changed = false;
				const next = current.map(phase => {
					if (phase.id !== phaseId) return phase;
					const tasks = phase.tasks.filter(task => task.id !== taskId);
					if (tasks.length === phase.tasks.length) return phase;
					changed = true;
					return { ...phase, tasks };
				});
				return changed ? next : current;
			});
		},
		[applyPhases],
	);

	const onDragEnd = useCallback(
		(event: DragEndEvent) => {
			const { active, over } = event;
			if (!over || active.id === over.id) return;
			const overId = String(over.id);
			applyPhases(current => {
				const sourcePhase = current.find(p => p.tasks.some(task => task.id === active.id));
				if (!sourcePhase) return current;
				const from = sourcePhase.tasks.findIndex(task => task.id === active.id);
				if (from < 0) return current;
				if (overId.startsWith("phase:") || overId.startsWith("phase-empty:")) {
					const targetPhaseId = overId.startsWith("phase-empty:")
						? overId.slice("phase-empty:".length)
						: overId.slice("phase:".length);
					const targetPhase = current.find(p => p.id === targetPhaseId);
					if (!targetPhase) return current;
					if (sourcePhase.id === targetPhase.id) {
						if (from === sourcePhase.tasks.length - 1) return current;
						return current.map(p =>
							p.id === sourcePhase.id ? { ...p, tasks: arrayMove(p.tasks, from, p.tasks.length - 1) } : p,
						);
					}
					const moved = sourcePhase.tasks[from];
					if (!moved) return current;
					return current.map(p => {
						if (p.id === sourcePhase.id) {
							return { ...p, tasks: p.tasks.filter(task => task.id !== moved.id) };
						}
						if (p.id === targetPhase.id) {
							return { ...p, tasks: [...p.tasks, moved] };
						}
						return p;
					});
				}
				const targetPhase = current.find(p => p.tasks.some(task => task.id === over.id));
				if (!targetPhase) return current;
				const to = targetPhase.tasks.findIndex(task => task.id === over.id);
				if (to < 0) return current;
				if (sourcePhase.id === targetPhase.id) {
					if (from === to) return current;
					return current.map(p => (p.id === sourcePhase.id ? { ...p, tasks: arrayMove(p.tasks, from, to) } : p));
				}
				const moved = sourcePhase.tasks[from];
				if (!moved) return current;
				return current.map(p => {
					if (p.id === sourcePhase.id) {
						return { ...p, tasks: p.tasks.filter(task => task.id !== moved.id) };
					}
					if (p.id === targetPhase.id) {
						const nextTasks = [...p.tasks];
						nextTasks.splice(to, 0, moved);
						return { ...p, tasks: nextTasks };
					}
					return p;
				});
			});
		},
		[applyPhases],
	);

	const togglePhase = useCallback((id: string) => {
		setCollapsed(prev => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}, []);

	const taskCounts = useMemo(() => {
		const tasks = phases.flatMap(phase => phase.tasks);
		return {
			running: tasks.filter(task => task.status === "in_progress").length,
			pending: tasks.filter(task => task.status === "pending").length,
			completed: tasks.filter(task => task.status === "completed").length,
		};
	}, [phases]);
	const taskSummary =
		taskCounts.running > 0 && taskCounts.pending > 0
			? t("dock.todo.runningAndPending", taskCounts)
			: taskCounts.running > 0
				? t("dock.todo.running", taskCounts)
				: taskCounts.pending > 0
					? t("dock.todo.pending", taskCounts)
					: t("dock.todo.completed", taskCounts);
	const summary = useMemo(() => buildTodoDockSummary(phases), [phases]);
	const displayedPhases = showFull ? phases : summary.phases;

	useEffect(() => {
		if (focused && phases.length === 0 && !reminderVisible) clearFocus();
	}, [clearFocus, focused, phases.length, reminderVisible]);

	if (phases.length === 0 && !reminderVisible) return null;

	return (
		<DockCard
			badge={
				<span className="min-w-0 wrap-anywhere text-omp-xs tabular-nums text-(--omp-muted)">{taskSummary}</span>
			}
			expandable
			icon={ListTodo}
			id="todo"
			title={t("dock.todo")}
		>
			<div className="space-y-2 px-2.5 py-2">
				{showFull && summary.totalCount > 0 && (
					<div className="flex items-center gap-2 px-1">
						<div
							aria-label={t("dock.todo")}
							aria-valuenow={taskCounts.completed}
							aria-valuemin={0}
							aria-valuemax={summary.totalCount}
							className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-(--omp-border-muted)"
							role="progressbar"
						>
							<div
								className="h-full rounded-full bg-(--omp-success)"
								style={{ width: `${(taskCounts.completed / summary.totalCount) * 100}%` }}
							/>
						</div>
						<span className="shrink-0 text-omp-xs tabular-nums text-(--omp-muted)">
							{taskCounts.completed}/{summary.totalCount}
						</span>
					</div>
				)}
				{reminderVisible && (
					<div className="mb-1.5 flex items-start gap-2 rounded-md border border-[color-mix(in_srgb,var(--omp-warning)_40%,transparent)] bg-transparent px-2.5 py-2">
						<AlertTriangle className="mt-px shrink-0 text-(--omp-warning)" size={13} />
						<div className="min-w-0 flex-1 text-omp-sm leading-snug text-(--omp-warning)">
							<span className="font-semibold">{t("todoPanel.reminder")}</span>
							<span className="text-(--omp-muted)">
								{` — ${t("todoPanel.reminderCount", { count: reminderTodos.length })}`}
							</span>
						</div>
						<button
							aria-label={t("todoPanel.dismissReminder")}
							className="shrink-0 text-(--omp-warning) opacity-70 transition-opacity hover:opacity-100"
							onClick={clearReminder}
							type="button"
						>
							<X size={12} />
						</button>
					</div>
				)}
				<DndContext collisionDetection={closestCenter} onDragEnd={onDragEnd} sensors={sensors}>
					{displayedPhases.map(phase => (
						<PhaseSection
							allowAdd={showFull}
							collapsed={collapsed.has(phase.id)}
							fullPhase={phases.find(candidate => candidate.id === phase.id)}
							hideHeader={phases.length === 1}
							key={phase.id}
							onAdd={addTask}
							onDelete={deleteTask}
							onPatch={patchTask}
							onToggle={() => togglePhase(phase.id)}
							phase={phase}
						/>
					))}
				</DndContext>
				{managed && !focused && summary.hiddenCount > 0 && (
					<button
						className="omp-pressable mt-1 flex w-full items-center justify-center rounded-md border border-dashed border-[var(--omp-border-muted)] px-2 py-1.5 text-omp-xs font-medium text-[var(--omp-link)] hover:border-[var(--omp-border-strong)]"
						onClick={() => focusCard("todo")}
						type="button"
					>
						{t("dock.viewAllTodos", { hidden: summary.hiddenCount, total: summary.totalCount })}
					</button>
				)}
			</div>
		</DockCard>
	);
}
