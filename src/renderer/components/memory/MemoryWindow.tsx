import {
	AlertTriangle,
	Brain,
	CheckCircle2,
	ChevronDown,
	FolderOpen,
	Layers,
	MoreHorizontal,
	PowerOff,
	RefreshCw,
	Settings2,
	Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useSessionList } from "../../hooks/use-session-list";
import { describeError } from "../../lib/errors";
import { cx, formatTimeAgo } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isSubagentSession } from "../../lib/session-tree";
import { useSessionStore } from "../../stores/session";
import { useSidebarPrefs } from "../../stores/sidebar-prefs";
import { usePendingSkillReviews } from "../../stores/skill-review";
import { useTabsStore } from "../../stores/tabs";
import { toast } from "../../stores/toast";
import { type MemoryTabId, useUiStore } from "../../stores/ui";
import { Button, ConfirmDialog, Modal, Spinner, type TabItem, Tabs } from "../common";
import { ContextMenu, type ContextMenuItem } from "../common/ContextMenu";
import { KnowledgeView } from "./KnowledgeView";
import { MemoryAcrossProjects } from "./MemoryAcrossProjects";
import { MemoryIntro, OtherBackend } from "./MemoryIntro";
import { type MemoryProjectOption, type MemoryStatus, memoryProjects, memoryStatus } from "./memory-model";
import { SkillsView } from "./SkillsView";
import { SourcesView } from "./SourcesView";
import { type MemoryProject, useMemoryProject } from "./use-memory-project";

function iso(ms: number | undefined): string | undefined {
	return ms !== undefined && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** A choice closes its menu before it acts (the menu leaves closing to its owner). */
function closing(items: ContextMenuItem[], close: () => void): ContextMenuItem[] {
	return items.map(item => ({
		...item,
		onSelect: () => {
			close();
			item.onSelect();
		},
	}));
}

function StatusLine({ status }: { status: MemoryStatus }) {
	const t = useT();
	switch (status.kind) {
		case "off":
			return <span className="text-(--omp-dim)">{t("memory.status.off")}</span>;
		case "reading":
			return (
				<span className="flex items-center gap-1.5 text-(--omp-muted)">
					<Spinner size="sm" />
					{status.elsewhere || status.total === 0
						? t("memory.status.readingElsewhere")
						: t("memory.status.reading", { done: Math.min(status.done + 1, status.total), total: status.total })}
				</span>
			);
		case "consolidating":
			return (
				<span className="flex items-center gap-1.5 text-(--omp-muted)">
					<Spinner size="sm" />
					{t("memory.status.consolidating")}
				</span>
			);
		case "failed":
			return (
				<span
					className="flex min-w-0 items-center gap-1.5 text-(--omp-warning)"
					title={status.error ? describeError(status.error) : undefined}
				>
					<AlertTriangle aria-hidden="true" className="shrink-0" size={13} />
					<span className="truncate">{t("memory.status.failed")}</span>
				</span>
			);
		case "empty":
			return (
				<span className="text-(--omp-dim)">
					{status.ready > 0
						? t("memory.status.emptyReady", { count: status.ready, plural: status.ready === 1 ? "" : "s" })
						: t("memory.status.empty")}
				</span>
			);
		case "current":
			return (
				<span className="flex min-w-0 items-center gap-1.5 text-(--omp-muted)">
					<CheckCircle2 aria-hidden="true" className="shrink-0 text-(--omp-success)" size={13} />
					<span className="truncate">
						{t("memory.status.current", { count: status.sessions, plural: status.sessions === 1 ? "" : "s" })}
						{status.updatedAt !== undefined && ` · ${formatTimeAgo(iso(status.updatedAt))}`}
						{status.ready > 0 && ` · ${t("memory.status.ready", { count: status.ready })}`}
					</span>
				</span>
			);
	}
}

function ProjectPicker({
	cwd,
	onChange,
	projects,
}: {
	cwd: string | null;
	onChange: (cwd: string | null) => void;
	projects: readonly MemoryProjectOption[];
}) {
	const t = useT();
	const buttonRef = useRef<HTMLButtonElement>(null);
	const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
	const current = projects.find(project => project.cwd === cwd);
	const scopeLabel = current?.label ?? cwd ?? t("memory.project.all");
	const ScopeIcon = cwd ? FolderOpen : Layers;
	const items: ContextMenuItem[] = [
		{
			id: "all",
			label: t("memory.project.all"),
			icon: cwd === null ? CheckCircle2 : Layers,
			onSelect: () => onChange(null),
		},
		...projects.map(project => ({
			id: project.cwd,
			label: project.label,
			description: project.cwd,
			icon: project.cwd === cwd ? CheckCircle2 : FolderOpen,
			onSelect: () => onChange(project.cwd),
		})),
	];

	return (
		<>
			<button
				ref={buttonRef}
				aria-expanded={menu !== null}
				aria-haspopup="menu"
				className="no-drag omp-pressable inline-flex h-7 min-w-0 max-w-72 items-center gap-1.5 rounded-lg border border-(--omp-border-muted) px-2 text-omp-sm font-normal tracking-normal text-(--omp-text-secondary) hover:border-(--omp-border-strong) hover:text-(--omp-text)"
				onClick={event => {
					const box = event.currentTarget.getBoundingClientRect();
					setMenu(current => (current ? null : { x: box.left, y: box.bottom + 4 }));
				}}
				title={cwd ?? undefined}
				type="button"
			>
				<ScopeIcon aria-hidden="true" className="shrink-0 text-(--omp-muted)" size={13} />
				<span className="truncate">{scopeLabel}</span>
				<ChevronDown aria-hidden="true" className="shrink-0 text-(--omp-dim)" size={12} />
			</button>
			{menu && (
				<ContextMenu
					items={closing(items, () => setMenu(null))}
					onClose={() => setMenu(null)}
					trigger={buttonRef.current}
					x={menu.x}
					y={menu.y}
				/>
			)}
		</>
	);
}

function ProjectActions({ project, onErase }: { project: MemoryProject; onErase: () => void }) {
	const t = useT();
	const buttonRef = useRef<HTMLButtonElement>(null);
	const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
	const overview = project.overview;
	const running = overview?.activity !== undefined;
	const hasFiles = Boolean(
		overview &&
			(overview.summary ||
				overview.full ||
				overview.notes.length > 0 ||
				overview.lessons.length > 0 ||
				overview.playbooks.length > 0),
	);
	const items: ContextMenuItem[] = [
		{
			id: "settings",
			label: t("memory.menu.settings"),
			icon: Settings2,
			onSelect: () => useUiStore.getState().openSettings("memory"),
		},
		{
			id: "folder",
			label: t("memory.menu.folder"),
			icon: FolderOpen,
			disabled: !hasFiles,
			onSelect: () => {
				if (overview) void window.omp.system.openPath(overview.root);
			},
		},
	];
	if (overview?.enabled) {
		items.push({
			id: "off",
			label: t("memory.menu.turnOff"),
			description: t("memory.menu.turnOffHint"),
			icon: PowerOff,
			onSelect: () => {
				void project.setEnabled(false).then(ok => {
					if (ok) toast({ variant: "info", message: t("memory.toast.off") });
				});
			},
		});
	}
	items.push({
		id: "erase",
		label: t("memory.menu.erase"),
		icon: Trash2,
		danger: true,
		disabled: !overview || running,
		disabledReason: running ? t("memory.menu.eraseBusy") : undefined,
		onSelect: onErase,
	});
	return (
		<>
			<button
				ref={buttonRef}
				aria-expanded={menu !== null}
				aria-haspopup="menu"
				aria-label={t("memory.menu.label")}
				className="rounded-lg p-1.5 text-(--omp-muted) transition-colors hover:bg-(--omp-bg-tertiary) hover:text-(--omp-text) disabled:opacity-40"
				disabled={!project.connected}
				onClick={event => {
					const box = event.currentTarget.getBoundingClientRect();
					setMenu(current => (current ? null : { x: Math.max(8, box.right - 240), y: box.bottom + 4 }));
				}}
				type="button"
			>
				<MoreHorizontal size={15} />
			</button>
			{menu && (
				<ContextMenu
					items={closing(items, () => setMenu(null))}
					onClose={() => setMenu(null)}
					trigger={buttonRef.current}
					x={menu.x}
					y={menu.y}
				/>
			)}
		</>
	);
}

export function MemoryWindow() {
	const t = useT();
	const open = useUiStore(state => state.memoryOpen);
	const tab = useUiStore(state => state.memoryTab);
	const close = useUiStore(state => state.closeMemory);
	const sessionCwd = useSessionStore(state => state.cwd);
	const sidecarStatus = useSessionStore(state => state.status);
	const sidecarError = useUiStore(state => state.sidecarError);
	const pendingSkills = usePendingSkillReviews();
	const [cwd, setCwd] = useState<string | null>(null);
	const [eraseOpen, setEraseOpen] = useState(false);
	const [erasing, setErasing] = useState(false);
	const [restarting, setRestarting] = useState(false);
	const [updatingCwd, setUpdatingCwd] = useState<string | null>(null);
	const erasingRef = useRef(false);
	const restartingRef = useRef(false);
	const updatingCwdRef = useRef<string | null>(null);
	const mountedRef = useRef(true);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	// Close any pending erase confirmation if the project or modal visibility changes.
	// biome-ignore lint/correctness/useExhaustiveDependencies: reset dialog whenever scope or visibility changes
	useEffect(() => {
		setEraseOpen(false);
	}, [cwd, open]);

	const { sessions, isLoading, error: projectsError, refresh: refreshProjects } = useSessionList("global");
	const aliases = useSidebarPrefs(state => state.groupAliases);
	const registered = useSidebarPrefs(state => state.registeredWorkspaces);
	const [workCwd, setWorkCwd] = useState<string | null>(null);

	useEffect(() => {
		let cancelled = false;
		void window.omp.sidecar
			.defaultWorkspace()
			.then(path => {
				if (!cancelled) setWorkCwd(path);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);

	const projects = useMemo(
		() =>
			memoryProjects(
				sessions.filter(session => !isSubagentSession(session)),
				{
					current: sessionCwd || null,
					aliases,
					registered,
					workCwd,
					workLabel: t("memory.project.recent"),
				},
			),
		[aliases, registered, sessionCwd, sessions, t, workCwd],
	);

	const project = useMemoryProject(open && tab !== "skills", cwd);
	const overview = project.overview;
	const status = overview ? memoryStatus(overview) : null;
	const running = overview?.activity !== undefined;
	const local = overview?.backend === "local" || overview?.backend === "off";

	const tabs: TabItem[] = useMemo(
		() => [
			{ id: "knowledge", label: t("memory.tab.knowledge") },
			{ id: "skills", label: t("memory.tab.skills"), badge: pendingSkills > 0 ? pendingSkills : undefined },
			{ id: "sources", label: t("memory.tab.sources") },
		],
		[pendingSkills, t],
	);

	const updating = cwd !== null && updatingCwd === cwd;

	const runUpdate = async () => {
		if (!cwd || updatingCwdRef.current === cwd) return;
		const target = cwd;
		updatingCwdRef.current = target;
		setUpdatingCwd(target);
		try {
			await project.update();
		} finally {
			if (updatingCwdRef.current === target) updatingCwdRef.current = null;
			if (mountedRef.current) setUpdatingCwd(current => (current === target ? null : current));
		}
	};

	const erase = async () => {
		if (!cwd || erasingRef.current) return;
		erasingRef.current = true;
		setErasing(true);
		try {
			const result = await project.edit({ kind: "erase" });
			if (result?.ok) toast({ variant: "success", message: t("memory.toast.erased") });
		} finally {
			erasingRef.current = false;
			if (mountedRef.current) {
				setErasing(false);
				setEraseOpen(false);
			}
		}
	};

	const handleRestartSidecar = async () => {
		if (restartingRef.current) return;
		const targetTabId = useTabsStore.getState().activeTabId;
		restartingRef.current = true;
		setRestarting(true);
		useUiStore.getState().clearSidecarError(targetTabId);
		try {
			await (targetTabId ? window.omp.sidecar.restart({ tabId: targetTabId }) : window.omp.sidecar.restart());
		} catch (error) {
			useUiStore.getState().setSidecarError(describeError(error), null, targetTabId);
		} finally {
			restartingRef.current = false;
			if (mountedRef.current) setRestarting(false);
		}
	};

	const sidecarUnavailable = sidecarStatus === "error" || sidecarStatus === "exited";

	const sidecarErrorBody = () => {
		const reason = sidecarError ?? (sidecarStatus === "error" ? t("sidecar.failedStart") : t("sidecar.exited"));
		return (
			<div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
				<AlertTriangle className="text-(--omp-error)" size={20} />
				<p className="max-w-md text-omp-sm text-(--omp-muted)">{describeError(reason)}</p>
				<Button
					disabled={restarting}
					icon={<RefreshCw size={13} />}
					loading={restarting}
					onClick={() => void handleRestartSidecar()}
					size="sm"
				>
					{t("sidecar.restart")}
				</Button>
			</div>
		);
	};

	const projectBody = () => {
		if (!project.connected) {
			if (sidecarUnavailable) return sidecarErrorBody();
			return (
				<div className="flex h-full items-center justify-center gap-2 text-omp-sm text-(--omp-dim)">
					<Spinner size="sm" />
					{t("memory.connecting")}
				</div>
			);
		}
		if (cwd === null) {
			return (
				<MemoryAcrossProjects
					error={projectsError}
					loading={isLoading}
					onOpen={setCwd}
					onRetry={() => refreshProjects(true)}
					projects={projects}
					showSources={tab === "sources"}
				/>
			);
		}
		if (project.error && !overview) {
			return (
				<div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
					<AlertTriangle className="text-(--omp-warning)" size={20} />
					<p className="max-w-md text-omp-sm text-(--omp-muted)">{project.error}</p>
					<Button onClick={() => void project.reload()} size="sm">
						{t("common.retry")}
					</Button>
				</div>
			);
		}
		if (!overview) {
			return (
				<div className="flex h-full items-center justify-center">
					<Spinner size="md" />
				</div>
			);
		}
		if (!local) return <OtherBackend backend={overview.backend} onSwitch={() => project.setEnabled(true)} />;
		if (!overview.enabled) return <MemoryIntro overview={overview} onEnable={() => project.setEnabled(true)} />;
		if (tab === "sources") return <SourcesView onOpenSession={close} overview={overview} project={project} />;
		return (
			<KnowledgeView
				onUpdate={() => void runUpdate()}
				overview={overview}
				project={project}
				updating={updating || running}
			/>
		);
	};

	return (
		<Modal
			dockable
			bodyClassName="p-0"
			onClose={close}
			open={open}
			size="lg"
			title={
				<span className="flex min-w-0 items-center gap-2.5">
					<Brain aria-hidden="true" className="shrink-0 text-(--omp-accent)" size={17} strokeWidth={1.75} />
					<span className="shrink-0">{t("memory.title")}</span>
					{tab !== "skills" && <ProjectPicker cwd={cwd} onChange={setCwd} projects={projects} />}
				</span>
			}
		>
			<div className="omp-docked-fill flex h-[min(78dvh,52rem)] min-h-0 flex-col">
				<div className="flex shrink-0 items-center gap-3 border-b border-(--omp-border-muted) pr-3 pl-4">
					<Tabs
						activeId={tab}
						ariaLabel={t("memory.title")}
						className="-mb-px shrink-0 border-b-0"
						onChange={id => useUiStore.setState({ memoryTab: id as MemoryTabId })}
						tabs={tabs}
					/>
					<div className="min-w-0 flex-1" />
					{tab !== "skills" && cwd !== null && status && (
						<div className="flex min-w-0 items-center gap-2 text-omp-sm">
							<StatusLine status={status} />
							{overview?.enabled && local && (
								<Button
									className={cx(running && "pointer-events-none")}
									disabled={running || updating}
									icon={<RefreshCw size={12} />}
									onClick={() => void runUpdate()}
									size="sm"
									title={t("memory.update.hint")}
									variant="secondary"
								>
									{t("memory.update.label")}
								</Button>
							)}
						</div>
					)}
					{tab !== "skills" &&
						(cwd !== null ? (
							<ProjectActions onErase={() => setEraseOpen(true)} project={project} />
						) : (
							<Button
								aria-label={t("memory.menu.settings")}
								icon={<Settings2 size={15} />}
								onClick={() => useUiStore.getState().openSettings("memory")}
								size="sm"
								title={t("memory.menu.settings")}
								variant="ghost"
							/>
						))}
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto">
					{sidecarUnavailable ? sidecarErrorBody() : tab === "skills" ? <SkillsView open={open} /> : projectBody()}
				</div>
			</div>
			<ConfirmDialog
				busy={erasing}
				confirmLabel={t("memory.erase.confirm")}
				message={t("memory.erase.message")}
				onCancel={() => {
					if (!erasingRef.current) setEraseOpen(false);
				}}
				onConfirm={() => void erase()}
				open={eraseOpen}
				title={t("memory.erase.title")}
				warning={t("memory.erase.warning")}
			/>
		</Modal>
	);
}
