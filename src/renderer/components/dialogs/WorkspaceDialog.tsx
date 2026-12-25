/**
 * Workspace manager (Codex-style): lists every known workspace (the cwds of
 * all sessions + the current project) with the current one highlighted, lets
 * the user jump to any of them (`setProject` → sidecar restarts there) or add
 * a new directory (native picker). Far richer than the bare breadcrumb picker.
 */

import { Check, Folder, FolderPlus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSessionList } from "../../hooks/use-session-list";
import { openNewSessionFromSidebar } from "../../hooks/use-session-switch";
import { describeError } from "../../lib/errors";
import { basename, cx } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { browsableSessions } from "../../lib/session-tree";
import { useTabRpc } from "../../lib/tab-rpc";
import { pickWorkspaceDirectory } from "../../lib/workspace-dirs";
import { useSessionStore } from "../../stores/session";
import { useSidebarPrefs } from "../../stores/sidebar-prefs";
import { toast } from "../../stores/toast";
import { Modal } from "../common";

interface WorkspaceRow {
	cwd: string;
	name: string;
	lastModified: number;
	sessionCount: number;
}

export function WorkspaceDialog({
	open,
	onClose,
	intent = "switch",
}: {
	open: boolean;
	onClose: () => void;
	/** "switch" = jump between workspaces (breadcrumb); "new-session" = the "+"
	 * button — picking a workspace starts a NEW session there. */
	intent?: "switch" | "new-session";
}) {
	const t = useT();
	const { sessions } = useSessionList("global");
	const cwd = useSessionStore(s => s.cwd);
	const workspaceLastUsed = useSidebarPrefs(s => s.workspaceLastUsed);
	const groupAliases = useSidebarPrefs(s => s.groupAliases);
	const registeredWorkspaces = useSidebarPrefs(s => s.registeredWorkspaces);
	const rpc = useTabRpc();
	const [target, setTarget] = useState("");
	const selectedRow = useRef<HTMLButtonElement>(null);
	const [names, setNames] = useState<string[]>([]);
	const [preset, setPreset] = useState("");
	const [loading, setLoading] = useState(false);
	const [opening, setOpening] = useState(false);
	const [busy, setBusy] = useState(false);
	const busyRef = useRef(false);
	const openGenRef = useRef(0);

	useEffect(() => {
		openGenRef.current += 1;
		if (!open) {
			busyRef.current = false;
			setTarget("");
			setNames([]);
			setPreset("");
			setLoading(false);
			setOpening(false);
			setBusy(false);
		}
		return () => {
			openGenRef.current += 1;
		};
	}, [open]);

	useEffect(() => {
		if (!open || intent !== "new-session") {
			setTarget("");
			return;
		}
		if (!target) return;
		selectedRow.current?.scrollIntoView({ block: "nearest" });
		let active = true;
		setLoading(true);
		setNames([]);
		setPreset("");
		void rpc
			.getWorkspacePresets(target)
			.then(result => {
				if (!active) return;
				if (!result.success) throw new Error(result.error);
				setNames((result.data as { names: string[] }).names);
			})
			.catch(error => {
				if (active) toast({ variant: "error", message: describeError(error) });
			})
			.finally(() => {
				if (active) setLoading(false);
			});
		return () => {
			active = false;
		};
	}, [open, intent, target, rpc]);

	const workspaces = useMemo<WorkspaceRow[]>(() => {
		const byCwd = new Map<string, WorkspaceRow>();
		// A subagent may run in a worktree of its own; it is not a project you opened.
		for (const session of browsableSessions(sessions)) {
			const modified = Date.parse(session.modified) || 0;
			const existing = byCwd.get(session.cwd);
			if (existing) {
				existing.sessionCount += 1;
				if (modified > existing.lastModified) existing.lastModified = modified;
			} else {
				byCwd.set(session.cwd, {
					cwd: session.cwd,
					name: basename(session.cwd) || session.cwd,
					lastModified: modified,
					sessionCount: 1,
				});
			}
		}
		for (const path of [...registeredWorkspaces, cwd, target]) {
			if (path && !byCwd.has(path)) {
				byCwd.set(path, { cwd: path, name: basename(path) || path, lastModified: 0, sessionCount: 0 });
			}
		}
		for (const workspace of byCwd.values()) {
			workspace.name = groupAliases[workspace.cwd] ?? workspace.name;
			workspace.lastModified = Math.max(workspace.lastModified, workspaceLastUsed[workspace.cwd] ?? 0);
		}
		return [...byCwd.values()].sort((a, b) => b.lastModified - a.lastModified);
	}, [sessions, cwd, target, groupAliases, registeredWorkspaces, workspaceLastUsed]);

	/** In-place workspace switches abort the active sidecar run. New-session
	 * intent opens an independent agent tab and does not need this guard. */
	const guardBusy = (): boolean => {
		const { isStreaming, isCompacting } = useSessionStore.getState();
		if (!isStreaming && !isCompacting) return false;
		toast({ variant: "warning", message: t("sessionSwitch.busyBlocked") });
		return true;
	};

	const newSessionHere = async (nextTarget: string) => {
		if (busyRef.current || opening) return;
		const gen = openGenRef.current;
		busyRef.current = true;
		setOpening(true);
		try {
			const ok = await openNewSessionFromSidebar({
				cwd: nextTarget,
				kind: "agent",
				...(preset ? { preset } : {}),
			});
			if (ok && openGenRef.current === gen) onClose();
		} catch (error) {
			toast({ variant: "error", title: t("titlebar.openProjectFailed"), message: describeError(error) });
		} finally {
			busyRef.current = false;
			if (openGenRef.current === gen) setOpening(false);
		}
	};

	const pick = async (nextTarget: string) => {
		if (busyRef.current || busy || opening) return;
		if (intent === "new-session") {
			setTarget(nextTarget);
			return;
		}
		// The breadcrumb already points at this workspace.
		if (nextTarget === cwd) {
			onClose();
			return;
		}
		if (guardBusy()) return;
		const gen = openGenRef.current;
		busyRef.current = true;
		setBusy(true);
		// Breadcrumb switching deliberately re-roots the current tab.
		try {
			const ok = await window.omp.sidecar.setProject(nextTarget);
			if (!ok) {
				toast({ variant: "error", title: t("workspaces.switchFailed"), message: nextTarget });
				return;
			}
			if (openGenRef.current === gen) onClose();
		} catch (error) {
			toast({ variant: "error", title: t("workspaces.switchFailed"), message: describeError(error) });
		} finally {
			busyRef.current = false;
			if (openGenRef.current === gen) setBusy(false);
		}
	};

	const addWorkspace = async () => {
		if (busyRef.current || busy || opening) return;
		if (intent === "switch" && guardBusy()) return;
		const gen = openGenRef.current;
		busyRef.current = true;
		setBusy(true);
		try {
			if (intent === "new-session") {
				const picked = await pickWorkspaceDirectory();
				if (picked && openGenRef.current === gen) setTarget(picked);
				return;
			}
			if ((await window.omp.sidecar.selectProject()) && openGenRef.current === gen) onClose();
		} catch (error) {
			toast({ variant: "error", title: t("titlebar.openProjectFailed"), message: describeError(error) });
		} finally {
			busyRef.current = false;
			if (openGenRef.current === gen) setBusy(false);
		}
	};

	const actionBusy = busy || opening;

	return (
		<Modal
			open={open}
			title={intent === "new-session" ? t("workspaces.newSessionTitle") : t("workspaces.title")}
			onClose={() => {
				if (!actionBusy) onClose();
			}}
			size="md"
		>
			<div className="flex flex-col gap-2">
				<button
					type="button"
					disabled={actionBusy}
					onClick={() => void addWorkspace()}
					className="omp-pressable flex items-center gap-2.5 rounded-xl border border-dashed border-[var(--omp-border)] px-3 py-2.5 text-omp-lg font-medium text-[var(--omp-accent)] transition-colors hover:border-[var(--omp-accent)] hover:bg-[var(--omp-selected-bg)] disabled:opacity-50"
				>
					<FolderPlus size={16} />
					{t("workspaces.add")}
				</button>

				<div className="max-h-[46vh] overflow-y-auto">
					{workspaces.length === 0 ? (
						<div className="px-2 py-8 text-center text-omp-md text-[var(--omp-muted)]">
							{t("workspaces.empty")}
						</div>
					) : (
						workspaces.map(ws => {
							const isCurrent = ws.cwd === (intent === "new-session" ? target : cwd);
							return (
								<button
									key={ws.cwd}
									aria-pressed={isCurrent}
									disabled={actionBusy}
									ref={ws.cwd === target ? selectedRow : undefined}
									type="button"
									onClick={() => void pick(ws.cwd)}
									className={cx(
										"omp-pressable group flex w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left transition-colors disabled:opacity-50",
										isCurrent ? "bg-[var(--omp-selected-bg)]" : "hover:bg-[var(--omp-selected-bg)]",
									)}
								>
									<Folder
										size={16}
										className={cx(
											"shrink-0",
											isCurrent ? "text-[var(--omp-accent)]" : "text-[var(--omp-dim)]",
										)}
									/>
									<span className="min-w-0 flex-1">
										<span className="flex items-baseline gap-2">
											<span
												className={cx(
													"truncate text-omp-lg font-medium",
													isCurrent ? "text-[var(--omp-text)]" : "text-[var(--omp-muted)]",
												)}
											>
												{ws.name}
											</span>
											{ws.sessionCount > 0 && (
												<span className="shrink-0 text-omp-sm text-[var(--omp-dim)]">
													{t("workspaces.sessionCount", { count: ws.sessionCount })}
												</span>
											)}
										</span>
										<span className="block truncate text-omp-sm text-[var(--omp-dim)]">{ws.cwd}</span>
									</span>
									{isCurrent ? (
										<span className="flex shrink-0 items-center gap-1 text-omp-sm font-medium text-[var(--omp-accent)]">
											<Check size={13} />
											{intent === "switch" && t("workspaces.current")}
										</span>
									) : null}
								</button>
							);
						})
					)}
				</div>
				{intent === "new-session" && target && (
					<div className="flex items-center justify-between gap-2 border-t border-(--omp-border) pt-2">
						<label>
							{t("cmd.modelpreset")}{" "}
							<select
								className="rounded-md border border-(--omp-input-border) bg-(--omp-input-bg) px-2 py-1 text-omp-sm text-(--omp-text)"
								disabled={loading}
								value={preset}
								onChange={event => setPreset(event.target.value)}
							>
								<option value="">{t("common.defaultParenthesized")}</option>
								{names.map(name => (
									<option key={name}>{name}</option>
								))}
							</select>
						</label>
						<button
							type="button"
							className="omp-pressable px-2 py-1"
							disabled={loading || opening}
							onClick={() => void newSessionHere(target)}
						>
							{t("sidebar.newSession")}
						</button>
					</div>
				)}
			</div>
		</Modal>
	);
}
