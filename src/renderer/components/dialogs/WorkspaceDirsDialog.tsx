/**
 * Workspace-directories dialog (TUI /dirs /add-dir /remove-dir /move parity):
 * lists the session's roots with the primary (cwd) badge, adds roots via the
 * native directory picker, removes non-primary roots behind an inline
 * confirm, and moves the session file's cwd association to a picked directory
 * (move_session → toast + session rehydrate). Mutations are blocked while
 * streaming — the server also refuses with the "busy" code.
 */
import { FolderGit2, FolderPlus, PackageOpen, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { RpcWorkspaceDirectoriesResult } from "../../../shared/rpc-types";
import { describeError } from "../../lib/errors";
import { useT } from "../../lib/i18n";
import { useTabRpc } from "../../lib/tab-rpc";
import {
	addWorkspaceDirectory,
	pickAndMoveSession,
	pickWorkspaceDirectory,
	type RpcWorkspaceDirectory,
	removeWorkspaceDirectory,
} from "../../lib/workspace-dirs";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { AsyncSection, Badge, Button, Modal } from "../common";

export function WorkspaceDirsDialog() {
	const tabRpc = useTabRpc();
	const tabId = useRuntimeTabId();
	const t = useT();
	const open = useUiStore(state => state.workspaceDirsOpen);
	const close = useUiStore(state => state.closeWorkspaceDirs);
	const busy = useSessionStore(state => state.isStreaming || state.isCompacting || state.isBackgroundCompacting);
	const sessionId = useSessionStore(state => state.sessionId);
	const sidecarReady = useSessionStore(state => state.status) === "ready";
	const [directories, setDirectories] = useState<RpcWorkspaceDirectory[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [mutating, setMutating] = useState(false);
	const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
	const openGenRef = useRef(0);
	const loadGenRef = useRef(0);
	const mutatingRef = useRef(false);

	const reload = useCallback(async () => {
		const gen = ++loadGenRef.current;
		setError(null);
		if (!sidecarReady) {
			setDirectories([]);
			setError(t("sidecar.notResponding"));
			setLoading(false);
			return;
		}
		setLoading(true);
		try {
			const response = await tabRpc.getDirectories();
			if (loadGenRef.current !== gen) return;
			if (response.success) {
				setDirectories((response.data as RpcWorkspaceDirectoriesResult | undefined)?.directories ?? []);
			} else {
				setError(describeError(response.error));
			}
		} catch (cause) {
			if (loadGenRef.current === gen) setError(describeError(cause));
		} finally {
			if (loadGenRef.current === gen) setLoading(false);
		}
	}, [sidecarReady, t, tabRpc.getDirectories]);

	useEffect(() => {
		if (!open) return;
		mutatingRef.current = false;
		setDirectories([]);
		setError(null);
		setMutating(false);
		setConfirmRemove(null);
		void sessionId;
		void reload();
		return () => {
			openGenRef.current += 1;
			loadGenRef.current += 1;
		};
	}, [open, reload, sessionId]);

	const onAdd = async (): Promise<void> => {
		if (!sidecarReady || busy || mutatingRef.current || mutating) return;
		const gen = openGenRef.current;
		mutatingRef.current = true;
		setMutating(true);
		try {
			const path = await pickWorkspaceDirectory();
			if (!path || openGenRef.current !== gen) return;
			const result = await addWorkspaceDirectory(path);
			if (result && openGenRef.current === gen) {
				loadGenRef.current += 1;
				setLoading(false);
				setError(null);
				setDirectories(result);
			}
		} catch (cause) {
			toast({ variant: "error", title: t("workspaceDirs.add"), message: describeError(cause) });
		} finally {
			if (openGenRef.current === gen) {
				mutatingRef.current = false;
				setMutating(false);
			}
		}
	};

	const onRemove = async (path: string): Promise<void> => {
		if (!sidecarReady || busy || mutatingRef.current || mutating) return;
		const gen = openGenRef.current;
		mutatingRef.current = true;
		setMutating(true);
		setConfirmRemove(null);
		try {
			const result = await removeWorkspaceDirectory(path);
			if (result && openGenRef.current === gen) {
				loadGenRef.current += 1;
				setLoading(false);
				setError(null);
				setDirectories(result);
			}
		} catch (cause) {
			toast({ variant: "error", title: t("workspaceDirs.remove"), message: describeError(cause) });
		} finally {
			if (openGenRef.current === gen) {
				mutatingRef.current = false;
				setMutating(false);
			}
		}
	};

	const onMove = async (): Promise<void> => {
		if (!sidecarReady || busy || mutatingRef.current || mutating) return;
		const gen = openGenRef.current;
		mutatingRef.current = true;
		setMutating(true);
		try {
			const moved = await pickAndMoveSession(tabId);
			// move_session returns only the new cwd — refetch for the post-move list.
			if (moved && openGenRef.current === gen) await reload();
		} catch (cause) {
			toast({ variant: "error", title: t("workspaceDirs.move"), message: describeError(cause) });
		} finally {
			if (openGenRef.current === gen) {
				mutatingRef.current = false;
				setMutating(false);
			}
		}
	};

	return (
		<Modal
			dockable
			onClose={() => {
				if (!mutating) close();
			}}
			open={open}
			size="md"
			title={t("workspaceDirs.title")}
		>
			<div className="flex flex-col gap-3">
				<div className="text-omp-xs text-(--omp-dim)">{t("workspaceDirs.subtitle")}</div>
				<div className="max-h-[38vh] min-h-16 overflow-y-auto rounded-md border border-(--omp-border-muted)">
					<AsyncSection
						className="min-h-24"
						empty={directories.length === 0}
						emptyLabel={t("workspaceDirs.empty")}
						error={error}
						hasData={directories.length > 0}
						loading={loading}
						loadingLabel={t("workspaceDirs.loading")}
						onRetry={() => void reload()}
					>
						{directories.map(directory => (
							<div
								className="flex items-center gap-2 border-b border-(--omp-border-muted) px-3 py-2 last:border-b-0"
								key={directory.path}
							>
								<FolderGit2 className="shrink-0 text-(--omp-dim)" size={14} />
								<span
									className="min-w-0 flex-1 truncate font-mono text-omp-xs text-(--omp-text)"
									title={directory.path}
								>
									{directory.path}
								</span>
								{directory.primary ? (
									<Badge variant="info">{t("workspaceDirs.primary")}</Badge>
								) : confirmRemove === directory.path ? (
									<span className="flex shrink-0 items-center gap-1">
										<Button
											disabled={mutating || busy || !sidecarReady}
											onClick={() => void onRemove(directory.path)}
											size="sm"
											variant="danger"
										>
											{t("common.confirm")}
										</Button>
										<Button
											disabled={mutating}
											onClick={() => setConfirmRemove(null)}
											size="sm"
											variant="ghost"
										>
											{t("common.cancel")}
										</Button>
									</span>
								) : (
									<Button
										disabled={mutating || busy || !sidecarReady}
										icon={<Trash2 size={13} />}
										onClick={() => setConfirmRemove(directory.path)}
										size="sm"
										title={
											!sidecarReady
												? t("sidecar.notResponding")
												: busy
													? t("workspaceDirs.busy")
													: t("workspaceDirs.remove")
										}
										variant="ghost"
									/>
								)}
							</div>
						))}
					</AsyncSection>
				</div>
				<div className="flex items-center justify-between gap-2">
					<Button
						disabled={mutating || busy || loading || !sidecarReady}
						icon={<FolderPlus size={14} />}
						onClick={() => void onAdd()}
						size="sm"
						title={!sidecarReady ? t("sidecar.notResponding") : busy ? t("workspaceDirs.busy") : undefined}
					>
						{t("workspaceDirs.add")}
					</Button>
				</div>
				<div className="rounded-md border border-(--omp-border-muted) p-3">
					<div className="mb-1 text-omp-xs font-medium text-(--omp-text)">{t("workspaceDirs.moveTitle")}</div>
					<div className="mb-2 text-omp-xs text-(--omp-dim)">{t("workspaceDirs.moveDesc")}</div>
					<Button
						disabled={mutating || busy || loading || !sidecarReady}
						icon={<PackageOpen size={14} />}
						onClick={() => void onMove()}
						size="sm"
						title={!sidecarReady ? t("sidecar.notResponding") : busy ? t("workspaceDirs.busy") : undefined}
					>
						{t("workspaceDirs.move")}
					</Button>
				</div>
			</div>
		</Modal>
	);
}
