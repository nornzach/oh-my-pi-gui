/**
 * The "sessions are still working" inventory behind the ⌘Q confirmation.
 *
 * Deliberately electron-free: the main process can only be unit-tested through
 * pure modules like this one, so the risk assessment (what counts as in-flight
 * work, which windows to name in the message) lives here while `app-quit.ts`
 * keeps just the dialog and the event latch.
 */

export interface WindowTabFact {
	windowId: number;
	tabId: string;
	/** A run or an automatic compaction is in flight on this tab. */
	inFlight: boolean;
}

export interface QuitRisk {
	workingTabs: number;
	totalTabs: number;
	/** Windows holding at least one working tab — the dialog names the count. */
	workingWindows: number;
	/** Scheduled task runs in flight (plan/23); they belong to no window. */
	runningTasks: number;
}

export function assessQuitRisk(facts: readonly WindowTabFact[], runningTasks = 0): QuitRisk {
	const workingWindows = new Set<number>();
	let workingTabs = 0;
	for (const fact of facts) {
		if (!fact.inFlight) continue;
		workingTabs++;
		workingWindows.add(fact.windowId);
	}
	const safeRunningTasks = Number.isFinite(runningTasks) && runningTasks > 0 ? Math.floor(runningTasks) : 0;
	return { workingTabs, totalTabs: facts.length, workingWindows: workingWindows.size, runningTasks: safeRunningTasks };
}

/** Idle tabs die quietly; live agent runs and scheduled runs always ask first. */
export function quitNeedsConfirmation(risk: QuitRisk): boolean {
	return risk.workingTabs > 0 || risk.runningTasks > 0;
}
