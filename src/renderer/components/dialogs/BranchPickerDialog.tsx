import { useTabRpc } from "../../lib/tab-rpc";
/**
 * Branch picker: lists the current session's user messages (via
 * rpc.getBranchMessages) and branches the session from the chosen entry via
 * rpc.branch(entryId). Follows the ModelPicker overlay pattern.
 */

import { GitBranch, History, RotateCw, Search, Undo2 } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useId, useMemo, useRef, useState } from "react";
import type { IpcCheckpointSummary } from "../../../shared/ipc-types";
import { describeError } from "../../lib/errors";
import { cx, formatTimeAgo } from "../../lib/format";
import { useT } from "../../lib/i18n";
import { isImeKeyEvent } from "../../lib/ime";
import { branchSessionFromEntry } from "../../lib/messages";
import { useSessionStore } from "../../stores/session";
import { useRuntimeTabId } from "../../stores/session-runtime-context";
import { toast } from "../../stores/toast";
import { useUiStore } from "../../stores/ui";
import { Button, ConfirmDialog, kbdClass, Modal, Spinner } from "../common";

interface BranchEntry {
	entryId: string;
	text: string;
}

interface ScopedCheckpoint extends IpcCheckpointSummary {
	sessionKey: string;
}

export function BranchPickerDialog() {
	const tabRpc = useTabRpc();
	const t = useT();
	const open = useUiStore(state => state.branchPickerOpen);
	const close = useUiStore(state => state.closeBranchPicker);
	const sidecarReady = useSessionStore(state => state.status) === "ready";
	const sessionId = useSessionStore(state => state.sessionId);
	const tabId = useRuntimeTabId();

	const [query, setQuery] = useState("");
	const [entries, setEntries] = useState<BranchEntry[]>([]);
	const [checkpoints, setCheckpoints] = useState<ScopedCheckpoint[]>([]);
	const [restoreWithBranch, setRestoreWithBranch] = useState(false);
	const [restoringId, setRestoringId] = useState<string | null>(null);
	const [pendingRestore, setPendingRestore] = useState<ScopedCheckpoint | null>(null);
	const [loading, setLoading] = useState(false);
	const [branching, setBranching] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [activeIndex, setActiveIndex] = useState(0);
	const inputRef = useRef<HTMLInputElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const openGenRef = useRef(0);
	const loadSeqRef = useRef(0);
	const busyRef = useRef(false);
	const listboxId = useId();

	const [attempt, setAttempt] = useState(0);

	useEffect(() => {
		void open;
		void tabId;
		openGenRef.current += 1;
		busyRef.current = false;
		setBranching(null);
		setRestoringId(null);
		setQuery("");
		setRestoreWithBranch(false);
		setPendingRestore(null);
		return () => {
			openGenRef.current += 1;
		};
	}, [open, tabId]);

	/* The retry button's bump is the only reason this effect re-runs; nothing inside
	   reads it. */
	// biome-ignore lint/correctness/useExhaustiveDependencies: retry re-reads by bump
	useEffect(() => {
		const seq = ++loadSeqRef.current;
		if (!open) return;
		setEntries([]);
		setCheckpoints([]);
		setLoading(true);
		setError(null);
		if (!sidecarReady) {
			setError(t("modelPicker.notConnected"));
			setLoading(false);
			return;
		}
		setActiveIndex(0);
		let cancelled = false;
		const rafId = requestAnimationFrame(() => {
			if (!cancelled) inputRef.current?.focus();
		});
		void tabRpc
			.getBranchMessages()
			.then(response => {
				if (cancelled || loadSeqRef.current !== seq) return;
				if (response.success) {
					const data = response.data as { messages?: BranchEntry[] } | undefined;
					setEntries(data?.messages ?? []);
				} else {
					setError(describeError(response.error));
				}
			})
			.catch(cause => {
				if (!cancelled && loadSeqRef.current === seq) setError(describeError(cause));
			})
			.finally(() => {
				if (!cancelled && loadSeqRef.current === seq) setLoading(false);
			});
		const keys = Array.from(new Set([sessionId, tabId].filter((k): k is string => Boolean(k))));
		if (keys.length > 0 && typeof window.omp?.checkpoints?.list === "function") {
			void Promise.all(
				keys.map(async key => {
					const list = await window.omp.checkpoints.list(key, tabId ?? undefined).catch(() => []);
					return Array.isArray(list) ? list.map(cp => ({ ...cp, sessionKey: key })) : [];
				}),
			)
				.then(groups => {
					if (cancelled || loadSeqRef.current !== seq) return;
					const seen = new Set<string>();
					const merged: ScopedCheckpoint[] = [];
					for (const group of groups) {
						for (const cp of group) {
							if (seen.has(cp.id)) continue;
							seen.add(cp.id);
							merged.push(cp);
						}
					}
					merged.sort((a, b) => b.createdAt - a.createdAt);
					setCheckpoints(merged);
				})
				.catch(() => {});
		} else {
			setCheckpoints([]);
		}
		return () => {
			cancelled = true;
			loadSeqRef.current += 1;
			if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
		};
	}, [attempt, open, sessionId, sidecarReady, t, tabId, tabRpc.getBranchMessages]);

	// Newest first — the RPC returns entries in session order.
	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		const list = q ? entries.filter(entry => entry.text.toLowerCase().includes(q)) : entries;
		return [...list].reverse();
	}, [entries, query]);

	// Clamp the highlight when the visible list shrinks (search, reload).
	useEffect(() => {
		setActiveIndex(index => Math.max(0, Math.min(index, Math.max(0, filtered.length - 1))));
	}, [filtered.length]);

	useEffect(() => {
		listRef.current?.querySelector(`[data-option-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
	}, [activeIndex]);

	const checkpointByEntry = useMemo(() => {
		const map = new Map<string, ScopedCheckpoint>();
		for (const cp of checkpoints) {
			if (cp.entryId) map.set(cp.entryId, cp);
		}
		return map;
	}, [checkpoints]);

	const runRestoreCheckpoint = async (cp: ScopedCheckpoint, gen: number) => {
		if (!cp.sessionKey || !window.omp?.checkpoints?.restore) return;
		setRestoringId(cp.id);
		try {
			const res = await window.omp.checkpoints.restore(cp.sessionKey, cp.id, tabId ?? undefined);
			if (!res.ok) {
				toast({
					variant: "error",
					title: t("branchPicker.restoreFailed"),
					message: res.error ?? t("common.unknownError"),
				});
				return;
			}
			toast({ variant: "success", message: t("branchPicker.restored", { label: cp.label }) });
		} catch (cause) {
			toast({ variant: "error", title: t("branchPicker.restoreFailed"), message: describeError(cause) });
		} finally {
			if (openGenRef.current === gen) setRestoringId(null);
		}
	};

	const restoreCheckpoint = async (cp: ScopedCheckpoint) => {
		if (busyRef.current || branching !== null || restoringId !== null) return;
		const gen = openGenRef.current;
		busyRef.current = true;
		try {
			await runRestoreCheckpoint(cp, gen);
		} finally {
			if (openGenRef.current === gen) busyRef.current = false;
		}
	};

	const select = async (entry: BranchEntry) => {
		if (!sidecarReady || busyRef.current || branching !== null || restoringId !== null) return;
		const gen = openGenRef.current;
		const matchingCp = restoreWithBranch ? checkpointByEntry.get(entry.entryId) : undefined;
		busyRef.current = true;
		setBranching(entry.entryId);
		try {
			const result = await branchSessionFromEntry(entry.entryId, tabId, tabRpc);
			if (result === "cancelled") {
				toast({ variant: "info", message: t("branchPicker.cancelled") });
				return;
			}
			if (openGenRef.current !== gen) return;
			if (matchingCp) {
				await runRestoreCheckpoint(matchingCp, gen);
			}
			if (openGenRef.current === gen) close();
		} catch (cause) {
			toast({ variant: "error", title: t("branchPicker.failed"), message: describeError(cause) });
		} finally {
			if (openGenRef.current === gen) {
				busyRef.current = false;
				setBranching(null);
			}
		}
	};

	const requestClose = () => {
		if (busyRef.current || branching !== null || restoringId !== null) return;
		close();
	};

	const onKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
		if (isImeKeyEvent(event)) return;
		switch (event.key) {
			case "ArrowDown":
				event.preventDefault();
				setActiveIndex(index => Math.min(index + 1, Math.max(0, filtered.length - 1)));
				break;
			case "ArrowUp":
				event.preventDefault();
				setActiveIndex(index => Math.max(index - 1, 0));
				break;
			case "Home":
				event.preventDefault();
				setActiveIndex(0);
				break;
			case "End":
				event.preventDefault();
				setActiveIndex(Math.max(0, filtered.length - 1));
				break;
			case "Enter": {
				event.preventDefault();
				const entry = filtered[activeIndex];
				if (entry) void select(entry);
				break;
			}
		}
	};

	// role="listbox" only when option rows actually render (loading / error /
	// empty states are plain status blocks, not listbox children).
	const showOptions = !error && !loading && filtered.length > 0;

	return (
		<Modal
			ariaLabel={t("branchPicker.searchLabel")}
			bodyClassName="p-0"
			chromeless
			onClose={requestClose}
			open={open}
			placement="top"
			size="picker"
		>
			<div className="flex h-full flex-col">
				<div className="flex items-center gap-2.5 border-b border-(--omp-border-muted) px-3.5 py-2.5">
					<Search className="shrink-0 text-(--omp-dim)" size={14} />
					<input
						aria-activedescendant={filtered.length > 0 ? `${listboxId}-option-${activeIndex}` : undefined}
						aria-controls={listboxId}
						aria-label={t("branchPicker.searchLabel")}
						className="min-w-0 flex-1 bg-transparent text-omp-md text-(--omp-text) placeholder:text-(--omp-dim) focus:outline-none"
						onChange={event => setQuery(event.target.value)}
						onKeyDown={onKeyDown}
						placeholder={t("branchPicker.placeholder")}
						ref={inputRef}
						value={query}
					/>
					<button
						aria-label={t("common.close")}
						className={cx(
							kbdClass("hint"),
							"cursor-pointer transition-colors hover:border-(--omp-border-accent) hover:text-(--omp-text)",
						)}
						disabled={branching !== null || restoringId !== null}
						onClick={requestClose}
						title={t("common.close")}
						type="button"
					>
						esc
					</button>
				</div>
				<div
					className="min-h-0 flex-1 overflow-y-auto p-1.5"
					id={listboxId}
					ref={listRef}
					role={showOptions ? "listbox" : undefined}
				>
					{error ? (
						<div className="flex flex-col items-center gap-2 py-10 text-center">
							<p role="alert" className="text-omp-xs text-[var(--omp-error)]">
								{error}
							</p>
							<Button
								icon={<RotateCw size={12} />}
								disabled={!sidecarReady}
								onClick={() => setAttempt(count => count + 1)}
								size="sm"
								title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
								variant="secondary"
							>
								{t("common.retry")}
							</Button>
						</div>
					) : loading ? (
						<div className="flex items-center justify-center gap-2 py-10">
							<Spinner size="sm" />
							<span className="text-omp-xs text-(--omp-dim)">{t("branchPicker.loading")}</span>
						</div>
					) : filtered.length === 0 ? (
						<div className="py-10 text-center text-omp-xs text-(--omp-dim)">
							{entries.length === 0 ? t("branchPicker.empty") : t("branchPicker.noMatch", { query })}
						</div>
					) : (
						filtered.map((entry, index) => {
							const isActive = index === activeIndex;
							return (
								<button
									aria-selected={isActive}
									className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left transition-colors ${
										isActive ? "bg-(--omp-selected-bg)" : "hover:bg-(--omp-bg-tertiary)"
									}`}
									data-option-index={index}
									disabled={branching !== null || restoringId !== null || !sidecarReady}
									title={!sidecarReady ? t("modelPicker.notConnected") : undefined}
									id={`${listboxId}-option-${index}`}
									key={entry.entryId}
									onClick={() => void select(entry)}
									onMouseEnter={() => setActiveIndex(index)}
									role="option"
									type="button"
								>
									<GitBranch
										className={`shrink-0 ${isActive ? "text-(--omp-accent)" : "text-(--omp-dim)"}`}
										size={13}
									/>
									<span className="min-w-0 flex-1 truncate text-omp-xs text-(--omp-text)">{entry.text}</span>
									{checkpointByEntry.has(entry.entryId) && (
										<span
											className="shrink-0 rounded border border-(--omp-border-muted) px-1 py-0.5 text-omp-xxs text-(--omp-dim)"
											title={t("branchPicker.checkpointAvailable")}
										>
											{t("branchPicker.checkpointBadge")}
										</span>
									)}
									{branching === entry.entryId && <Spinner size="sm" />}
								</button>
							);
						})
					)}
				</div>
				{checkpoints.length > 0 && (
					<div className="border-t border-(--omp-border-muted) px-3 py-2">
						<div className="mb-1.5 flex items-center justify-between gap-2">
							<span className="flex items-center gap-1.5 text-omp-xs font-medium text-(--omp-muted)">
								<History size={12} />
								{t("branchPicker.checkpointsTitle", { count: checkpoints.length })}
							</span>
							{checkpointByEntry.size > 0 && (
								<label className="flex cursor-pointer items-center gap-1.5 text-omp-xs text-(--omp-dim)">
									<input
										checked={restoreWithBranch}
										onChange={e => setRestoreWithBranch(e.target.checked)}
										type="checkbox"
									/>
									<span>{t("branchPicker.restoreWithBranch")}</span>
								</label>
							)}
						</div>
						<div className="flex max-h-28 flex-col gap-1 overflow-y-auto">
							{checkpoints.map(cp => (
								<div
									key={cp.id}
									className="flex items-center gap-2 rounded px-1.5 py-1 text-omp-xs hover:bg-(--omp-bg-tertiary)"
								>
									<span className="min-w-0 flex-1 truncate text-(--omp-text)">{cp.label}</span>
									<span className="shrink-0 text-omp-xxs text-(--omp-dim)">
										{formatTimeAgo(new Date(cp.createdAt).toISOString())}
									</span>
									<button
										className="inline-flex shrink-0 items-center gap-1 rounded border border-(--omp-border-muted) px-1.5 py-0.5 text-omp-xxs text-(--omp-link) hover:bg-(--omp-selected-bg) disabled:opacity-50"
										disabled={restoringId !== null || branching !== null}
										onClick={() => setPendingRestore(cp)}
										type="button"
									>
										<Undo2 size={10} />
										{t("branchPicker.restoreFiles")}
									</button>
								</div>
							))}
						</div>
					</div>
				)}
			</div>
			<ConfirmDialog
				confirmLabel={t("branchPicker.restoreFiles")}
				message={t("branchPicker.restoreConfirm", { label: pendingRestore?.label ?? "" })}
				onCancel={() => setPendingRestore(null)}
				onConfirm={() => {
					const target = pendingRestore;
					setPendingRestore(null);
					if (target) void restoreCheckpoint(target);
				}}
				open={pendingRestore !== null}
				title={t("branchPicker.restoreFiles")}
			/>
		</Modal>
	);
}
