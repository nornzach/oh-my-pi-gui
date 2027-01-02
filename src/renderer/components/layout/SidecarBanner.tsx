/**
 * Global sidecar status banner. Shows when the agent process is not usable:
 * failed, exited, crash-looping through its restart attempts, or "ready" but
 * failing health checks. Restart attempts are amber progress reporting; the
 * rest is an error with a restart action.
 */

import { AlertTriangle, FolderOpen, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { pickWorkspaceDirectory } from "../../lib/workspace-dirs";
import { useSessionStore } from "../../stores/session";
import { useTabsStore } from "../../stores/tabs";
import { useUiStore } from "../../stores/ui";

export function SidecarBanner() {
	const t = useT();
	const activeTabId = useTabsStore(s => s.activeTabId);
	const activeTabErrorCode = useTabsStore(s =>
		s.activeTabId ? (s.tabs.find(tab => tab.id === s.activeTabId)?.errorCode ?? null) : null,
	);
	const status = useSessionStore(s => s.status);
	const sessionErrorCode = useSessionStore(s => s.errorCode);
	const cwd = useSessionStore(s => s.cwd);
	const sidecarError = useUiStore(s => s.sidecarError);
	const sidecarRestart = useUiStore(s => s.sidecarRestart);
	const sidecarDismissed = useUiStore(s => s.sidecarDismissed);
	const clearSidecarError = useUiStore(s => s.clearSidecarError);
	const setSidecarError = useUiStore(s => s.setSidecarError);
	const dismissSidecarBanner = useUiStore(s => s.dismissSidecarBanner);
	const [relocating, setRelocating] = useState(false);

	const restarting = status === "restarting";
	const errorCode = sessionErrorCode ?? activeTabErrorCode;
	const missingWorkspace = !restarting && errorCode === "missing_workspace";
	// Show banner when the sidecar is down, respawning itself, or a health check
	// failed on a nominally "ready" process.
	const show = restarting || status === "error" || status === "exited" || sidecarError !== null || missingWorkspace;
	if (!show || sidecarDismissed) return null;

	const handleChooseFolder = async () => {
		if (relocating) return;
		const targetTabId = activeTabId;
		setRelocating(true);
		try {
			const folder = await pickWorkspaceDirectory();
			if (!folder) return;
			clearSidecarError(targetTabId);
			const relocated = targetTabId
				? await useTabsStore.getState().relocateTabCwd(targetTabId, folder)
				: await window.omp.sidecar.setProject(folder);
			if (!relocated && !useUiStore.getState().sidecarError) {
				setSidecarError(t("sidecar.failedStart"), null, targetTabId);
			}
		} catch (error) {
			setSidecarError(describeError(error), null, targetTabId);
		} finally {
			setRelocating(false);
		}
	};

	const progress =
		sidecarRestart === null
			? null
			: restarting
				? t("sidecar.attempt", { attempt: sidecarRestart.attempt, maxAttempts: sidecarRestart.maxAttempts })
				: status === "error"
					? t("sidecar.exhausted", { maxAttempts: sidecarRestart.maxAttempts })
					: null;
	const reason =
		sidecarError ??
		(status === "error"
			? t("sidecar.failedStart")
			: status === "exited"
				? t("sidecar.exited")
				: restarting
					? t("sidecar.restartingTitle")
					: t("sidecar.notResponding"));

	return (
		<div
			role="status"
			className={`flex items-center gap-3 border-b px-4 py-2.5 ${
				restarting
					? "border-[var(--omp-warning)]/30 bg-[var(--omp-warning-dim)]"
					: "border-[var(--omp-error)]/30 bg-[var(--omp-error)]/10"
			}`}
		>
			{restarting ? (
				<RefreshCw size={16} className="shrink-0 animate-spin text-[var(--omp-warning)]" />
			) : (
				<AlertTriangle size={16} className="shrink-0 text-[var(--omp-error)]" />
			)}
			<div className="min-w-0 flex-1">
				<div
					className={`text-omp-md font-medium ${
						restarting ? "text-[var(--omp-warning)]" : "text-[var(--omp-error)]"
					}`}
				>
					{restarting ? t("sidecar.restartingTitle") : t("sidecar.title")}
				</div>
				<div className="truncate text-omp-sm text-[var(--omp-muted)]" title={reason}>
					{missingWorkspace
						? t("sidecar.missingWorkspaceHint")
						: progress
							? `${progress} — ${describeError(reason)}`
							: describeError(reason)}
				</div>
				{cwd && <div className="text-omp-xs text-[var(--omp-dim)]">{t("sidecar.project", { cwd })}</div>}
			</div>
			{missingWorkspace && (
				<button
					type="button"
					disabled={relocating}
					onClick={() => void handleChooseFolder()}
					className="omp-pressable flex shrink-0 items-center gap-1.5 rounded-md bg-[var(--omp-btn-primary-bg)] px-2.5 py-1 text-omp-sm font-medium text-[var(--omp-btn-primary-text)] hover:brightness-110 disabled:opacity-50"
				>
					<FolderOpen size={12} />
					{t("sidecar.chooseFolder")}
				</button>
			)}
			<button
				type="button"
				onClick={() => {
					const targetTabId = activeTabId;
					clearSidecarError(targetTabId);
					void Promise.resolve(
						targetTabId ? window.omp.sidecar.restart({ tabId: targetTabId }) : window.omp.sidecar.restart(),
					).catch(error => {
						setSidecarError(describeError(error), null, targetTabId);
					});
				}}
				className="omp-pressable flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--omp-border-muted)] px-2.5 py-1 text-omp-sm font-medium text-[var(--omp-text)] hover:bg-[var(--omp-selected-bg)]"
			>
				<RefreshCw size={11} />
				{t("sidecar.restart")}
			</button>
			<button
				type="button"
				onClick={() => dismissSidecarBanner(activeTabId)}
				aria-label={t("common.close")}
				className="omp-pressable flex shrink-0 items-center justify-center rounded-md p-1 text-[var(--omp-dim)] hover:bg-[var(--omp-selected-bg)] hover:text-[var(--omp-text)]"
			>
				<X size={12} />
			</button>
		</div>
	);
}
