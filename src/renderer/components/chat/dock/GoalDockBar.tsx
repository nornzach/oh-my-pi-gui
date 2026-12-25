import { LoaderCircle, Pause, Pencil, Play, Target, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { isTerminalGoalStatus } from "../../../hooks/session-hydration";
import { useTabGuard } from "../../../hooks/use-tab-guard";
import { describeError } from "../../../lib/errors";
import { useT } from "../../../lib/i18n";
import { useTabRpc } from "../../../lib/tab-rpc";
import { type SessionStore, useSessionStore } from "../../../stores/session";
import { sessionRuntimeStore } from "../../../stores/session-runtime-context";
import { toast } from "../../../stores/toast";
import { useUiStore } from "../../../stores/ui";

type GoalAction = "pause" | "resume" | "drop";

/** Compact, persistent control strip for the session's active, paused, or budget-limited goal. */
export function GoalDockBar() {
	const t = useT();
	const rpc = useTabRpc();
	const goal = useSessionStore(state => state.goal);
	const goalState = useSessionStore(state => state.goalState);
	const openModes = useUiStore(state => state.openModes);
	const [busy, setBusy] = useState<GoalAction | null>(null);
	const busyRef = useRef(false);
	const { capture, isActive } = useTabGuard();

	if (!goal || isTerminalGoalStatus(goalState?.status)) return null;

	const paused = goalState?.status === "paused";
	const budgetLimited = goalState?.status === "budget-limited";
	const objective = goal.objective?.trim() || t("input.goal.label");
	const statusLabel = paused
		? t("dock.goal.paused")
		: budgetLimited
			? t("modesPanel.goal.statusValue.budgetLimited")
			: t("dock.goal.active");

	const runAction = async (action: GoalAction) => {
		if (busyRef.current) return;
		const origin = capture();
		if (!origin) return;
		busyRef.current = true;
		setBusy(action);

		try {
			const response = await rpc.setGoal({ action });
			if (!isActive(origin)) return;
			if (!response.success) {
				toast({ variant: "error", title: t("dock.goal.actionFailed"), message: response.error });
				return;
			}
			const targetStore = sessionRuntimeStore<SessionStore>(origin.tabId, "session") ?? useSessionStore;
			if (action === "drop") targetStore.setState({ goal: null, goalState: null });
			else targetStore.setState({ goalState: { status: action === "pause" ? "paused" : "active" } });
		} catch (cause) {
			if (!isActive(origin)) return;
			toast({ variant: "error", title: t("dock.goal.actionFailed"), message: describeError(cause) });
		} finally {
			busyRef.current = false;
			setBusy(null);
		}
	};

	return (
		<div className="omp-goal-dock flex min-w-0 items-center gap-2 rounded-[14px] border border-[var(--omp-border)] px-3 py-2">
			<Target aria-hidden="true" className="shrink-0 text-[var(--omp-muted)]" size={16} />
			<span
				className={`shrink-0 text-omp-lg font-semibold ${
					budgetLimited ? "text-[var(--omp-error)]" : "text-[var(--omp-text)]"
				}`}
			>
				{statusLabel}
			</span>
			<span className="min-w-0 flex-1 truncate text-omp-lg text-[var(--omp-text)]" title={objective}>
				{objective}
			</span>
			{!budgetLimited && (
				<button
					aria-label={paused ? t("modesPanel.goal.resume") : t("modesPanel.goal.pause")}
					className="omp-goal-dock-action omp-pressable"
					disabled={busy !== null}
					onClick={() => void runAction(paused ? "resume" : "pause")}
					type="button"
				>
					{busy === "pause" || busy === "resume" ? (
						<LoaderCircle className="animate-spin" size={15} />
					) : paused ? (
						<Play size={15} />
					) : (
						<Pause size={15} />
					)}
				</button>
			)}
			<button
				aria-label={t("dock.goal.edit")}
				className="omp-goal-dock-action omp-pressable"
				disabled={busy !== null}
				onClick={() => openModes("goal")}
				type="button"
			>
				<Pencil size={15} />
			</button>
			<button
				aria-label={t("modesPanel.goal.drop")}
				className="omp-goal-dock-action omp-pressable hover:text-[var(--omp-error)]"
				disabled={busy !== null}
				onClick={() => void runAction("drop")}
				type="button"
			>
				{busy === "drop" ? <LoaderCircle className="animate-spin" size={15} /> : <Trash2 size={15} />}
			</button>
		</div>
	);
}
